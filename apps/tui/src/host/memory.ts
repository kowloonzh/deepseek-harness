/**
 * Host plugin behind the TUI's memory: it learns from past Sessions in the background and adds
 * what it learned to the start of each new Session.
 *
 * - Read: at the first step of a root Session's turn, when the conversation holds no memory
 *   context yet, it appends the memory instructions and `memory_summary.md` (cut to a bound) as a
 *   durable context message, so the request can be rebuilt from the log.
 * - Extraction: after a start delay and then on an interval, Sessions idle for long enough whose
 *   activity is newer than their last extraction are rendered and sent to the extraction model;
 *   the results are stored per Session under `.state/stage1/`.
 * - Consolidation: the selected results become `raw_memories.md` and `rollout_summaries/`; when
 *   the folder differs from its git baseline, a dedicated Agent working in the memory folder
 *   updates `MEMORY.md`, `memory_summary.md`, and `skills/`, and the result becomes the baseline.
 * - `tui-memory` command: status, an immediate pass, and notes for the next consolidation.
 *
 * Several Hosts may share one memory folder; `memory-store.ts` describes how they coordinate. The
 * TUI writes this plugin into the Web profile patch; `config:` under that entry overrides the
 * defaults below.
 */

import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionHeader, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { expandHome } from '../home.ts'
import {
  MEMORY_COMMAND,
  OWNED_HOST_ENV,
  defaultMemoryRoot,
  parseMemoryCommandRequest,
  type MemoryCommandRequest,
  type MemoryPassReport,
  type MemoryStatus,
} from '../memory.ts'
import {
  EXTRACTION_SYSTEM,
  boundSummary,
  consolidationTask,
  trimTask,
  extractionInput,
  parseExtractionOutput,
  readPathText,
  renderTranscript,
} from './memory-prompts.ts'
import {
  acquireLease,
  clearFailure,
  commitBaseline,
  failureAllowsRetry,
  failureGaveUp,
  countPendingNotes,
  countedMemoryFile,
  drainUsage,
  ensureMemoryRoot,
  appendUsage,
  leaseHolder,
  memoryPaths,
  newHostId,
  handbookBlocks,
  readAllFailures,
  readAllStage1,
  readFailure,
  readStage1,
  recordFailure,
  readJson,
  restoreStaged,
  trimBlocks,
  redactSecrets,
  selectForConsolidation,
  sessionFileName,
  stagedDiff,
  stagedTree,
  summaryFileName,
  syncInputs,
  writeNote,
  writeStage1,
  writeWhole,
  type Lease,
  type Stage1Record,
  type FailureRecord,
} from './memory-store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tui-memory': { kind: 'tui-memory' } & ContextFormed
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'tui-memory-extraction': true
  }
}

export const name = MEMORY_COMMAND
export const inject = ['agents', 'commands', 'llm', 'sessionQuery', 'sessions']

/** Plugin options, set under the entry's `config:` in the profile patch. */
export interface Config {
  /** Memory folder; defaults to `memory/` under `DSH_HOME` (`~/.dsh`). */
  readonly root?: string | undefined
  /** Whether new Sessions get the memory summary. */
  readonly injectSummary: boolean
  /** Whether Sessions are extracted and consolidated in the background. */
  readonly background: boolean
  /** Provider route for extraction; with `extractModel`. */
  readonly extractProvider?: string | undefined
  /**
   * Model for extraction; with `extractProvider`. Unset: a model whose id ends in
   * `extractModelSuffix`, preferring the default provider, else the default model.
   */
  readonly extractModel?: string | undefined
  /** Model id ending looked up when no extraction route is set. */
  readonly extractModelSuffix: string
  /** Provider route of the consolidation Agent; with `consolidateModel`. Unset: the default model. */
  readonly consolidateProvider?: string | undefined
  readonly consolidateModel?: string | undefined
  /** Wait before the first pass after load, in milliseconds. */
  readonly startDelayMs: number
  /** Wait before the first pass in a Host the TUI started for itself, which ends with the TUI. */
  readonly ownedHostStartDelayMs: number
  /** Time between passes, in milliseconds. */
  readonly intervalMs: number
  /** Sessions last active longer ago than this are not extracted, in days. */
  readonly maxSessionAgeDays: number
  /** Sessions are extracted only after this long without a prompt, in hours. */
  readonly minIdleHours: number
  /** Sessions whose rendered transcript is shorter than this are kept out of memory without a model call, in characters. */
  readonly minTranscriptChars: number
  /** Regular expressions over a Session's working directory that keep it out of memory, such as scratch and test folders. */
  readonly excludeCwdPatterns: readonly string[]
  /** Sessions extracted in one pass. */
  readonly maxSessionsPerRun: number
  /** Extractions running at once. */
  readonly concurrency: number
  /** Rendered Session bound for extraction, in characters. */
  readonly maxInputChars: number
  /** One tool call or result in the rendering, in characters. */
  readonly maxToolChars: number
  /** Output token bound of one extraction. */
  readonly extractMaxTokens: number
  /** How long one extraction may take, in milliseconds. */
  readonly extractTimeoutMs: number
  /** Failed extractions of a Session after which it waits for new activity instead of a retry. */
  readonly maxExtractAttempts: number
  /** Sessions one consolidation uses at most. */
  readonly maxMemories: number
  /** Extracted Sessions not read or made for this long are dropped, in days. */
  readonly maxUnusedDays: number
  /** Summary bound added to a new Session, in characters. */
  readonly maxSummaryChars: number
  /** Size the consolidation keeps `memory_summary.md` under, in bytes. */
  readonly summaryBytes: number
  /** Size bound of `MEMORY.md`, in bytes; a trim pass condenses its last blocks while it is over. */
  readonly memoryBytes: number
  /** Bytes one trim pass takes out of `MEMORY.md` at most, so the agent reads a bounded part of it. */
  readonly trimStepBytes: number
  /** Time between trim passes while `MEMORY.md` stays over its bound, in hours. */
  readonly trimIntervalHours: number
  /** Consolidation diff bound given to the Agent, in characters. */
  readonly maxDiffChars: number
  /** How long one consolidation may take, in milliseconds. */
  readonly consolidationTimeoutMs: number
  /** Lease length; a holder renews at a third of it, in milliseconds. */
  readonly leaseTtlMs: number
  /** Codex memory folder imported when the memory folder is created; '' imports nothing. */
  readonly codexRoot: string
}

const DEFAULTS: Config = {
  injectSummary: true,
  background: true,
  extractModelSuffix: 'deepseek-v4-flash',
  startDelayMs: 60_000,
  ownedHostStartDelayMs: 600_000,
  intervalMs: 3_600_000,
  maxSessionAgeDays: 10,
  minIdleHours: 6,
  minTranscriptChars: 1_000,
  excludeCwdPatterns: ['(^|/)tmp(/|$)', '^/private/var/folders/', '^/var/folders/'],
  maxSessionsPerRun: 4,
  concurrency: 2,
  maxInputChars: 120_000,
  maxToolChars: 2_000,
  extractMaxTokens: 8_000,
  extractTimeoutMs: 300_000,
  maxExtractAttempts: 4,
  maxMemories: 256,
  maxUnusedDays: 30,
  maxSummaryChars: 12_000,
  summaryBytes: 10_000,
  memoryBytes: 300_000,
  trimStepBytes: 150_000,
  trimIntervalHours: 6,
  maxDiffChars: 400_000,
  consolidationTimeoutMs: 1_200_000,
  leaseTtlMs: 120_000,
  codexRoot: join(homedir(), '.codex', 'memories'),
}

type TextKey = 'root' | 'extractProvider' | 'extractModel' | 'extractModelSuffix' | 'consolidateProvider' | 'consolidateModel' | 'codexRoot'
type CountKey = {
  [K in keyof Config]-?: Config[K] extends number ? K : never
}[keyof Config]

interface ConfigIssue {
  readonly message: string
  readonly path?: readonly PropertyKey[]
}

/**
 * Standard Schema validator for {@link Config}, which the loader runs on the entry's `config:`.
 * Written by hand: the TUI carries no schema library.
 */
/** Counts for which 0 is meaningful: start at once, or extract a Session as soon as it is idle. */
const ZERO_ALLOWED: ReadonlySet<string> = new Set(['startDelayMs', 'ownedHostStartDelayMs', 'minIdleHours'])

export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-tui',
    validate(value: unknown): { readonly value: Config } | { readonly issues: readonly ConfigIssue[] } {
      if (value === undefined || value === null) return { value: DEFAULTS }
      if (typeof value !== 'object' || Array.isArray(value)) return { issues: [{ message: 'expected an object' }] }
      const input = value as Readonly<Record<string, unknown>>
      const issues: ConfigIssue[] = []
      const known = new Set<string>([...Object.keys(DEFAULTS), 'root', 'extractProvider', 'extractModel', 'consolidateProvider', 'consolidateModel'])
      for (const key of Object.keys(input)) if (!known.has(key)) issues.push({ message: 'unknown option', path: [key] })
      const text = (key: TextKey, allowEmpty = false): string | undefined => {
        const item = input[key]
        if (item === undefined) return key in DEFAULTS ? DEFAULTS[key as keyof Config] as string : undefined
        if (typeof item === 'string' && (allowEmpty || item !== '')) return item
        issues.push({ message: 'expected a non-empty string', path: [key] })
        return undefined
      }
      const flag = (key: 'injectSummary' | 'background'): boolean => {
        const item = input[key]
        if (item === undefined) return DEFAULTS[key]
        if (typeof item === 'boolean') return item
        issues.push({ message: 'expected a boolean', path: [key] })
        return DEFAULTS[key]
      }
      const count = (key: CountKey): number => {
        const item = input[key]
        if (item === undefined) return DEFAULTS[key]
        if (typeof item === 'number' && Number.isSafeInteger(item) && item >= (ZERO_ALLOWED.has(key) ? 0 : 1)) return item
        issues.push({ message: ZERO_ALLOWED.has(key) ? 'expected a non-negative integer' : 'expected a positive integer', path: [key] })
        return DEFAULTS[key]
      }
      const patterns = (key: 'excludeCwdPatterns'): readonly string[] => {
        const item = input[key]
        if (item === undefined) return DEFAULTS[key]
        if (!Array.isArray(item)) {
          issues.push({ message: 'expected a list of regular expressions', path: [key] })
          return DEFAULTS[key]
        }
        for (const [index, pattern] of item.entries()) {
          try {
            if (typeof pattern !== 'string') throw new TypeError('not a string')
            void new RegExp(pattern, 'u')
          } catch (error) {
            issues.push({ message: `expected a regular expression: ${error instanceof Error ? error.message : String(error)}`, path: [key, index] })
          }
        }
        return item as readonly string[]
      }
      const folder = (key: 'root'): string | undefined => {
        const item = text(key)
        // A relative folder would depend on where the Host was started.
        if (item !== undefined && !isAbsolute(expandHome(item))) issues.push({ message: 'expected an absolute folder or one under ~', path: [key] })
        return item
      }
      const config: Config = {
        root: folder('root'),
        injectSummary: flag('injectSummary'),
        background: flag('background'),
        extractProvider: text('extractProvider'),
        extractModel: text('extractModel'),
        extractModelSuffix: text('extractModelSuffix') ?? DEFAULTS.extractModelSuffix,
        consolidateProvider: text('consolidateProvider'),
        consolidateModel: text('consolidateModel'),
        startDelayMs: count('startDelayMs'),
        ownedHostStartDelayMs: count('ownedHostStartDelayMs'),
        intervalMs: count('intervalMs'),
        maxSessionAgeDays: count('maxSessionAgeDays'),
        minIdleHours: count('minIdleHours'),
        minTranscriptChars: count('minTranscriptChars'),
        excludeCwdPatterns: patterns('excludeCwdPatterns'),
        maxSessionsPerRun: count('maxSessionsPerRun'),
        concurrency: count('concurrency'),
        maxInputChars: count('maxInputChars'),
        maxToolChars: count('maxToolChars'),
        extractMaxTokens: count('extractMaxTokens'),
        extractTimeoutMs: count('extractTimeoutMs'),
        maxExtractAttempts: count('maxExtractAttempts'),
        maxMemories: count('maxMemories'),
        maxUnusedDays: count('maxUnusedDays'),
        maxSummaryChars: count('maxSummaryChars'),
        summaryBytes: count('summaryBytes'),
        memoryBytes: count('memoryBytes'),
        trimStepBytes: count('trimStepBytes'),
        trimIntervalHours: count('trimIntervalHours'),
        maxDiffChars: count('maxDiffChars'),
        consolidationTimeoutMs: count('consolidationTimeoutMs'),
        leaseTtlMs: count('leaseTtlMs'),
        codexRoot: text('codexRoot', true) ?? DEFAULTS.codexRoot,
      }
      for (const [provider, model] of [['extractProvider', 'extractModel'], ['consolidateProvider', 'consolidateModel']] as const) {
        if ((config[provider] === undefined) !== (config[model] === undefined)) {
          issues.push({ message: `set ${provider} and ${model} together`, path: [config[provider] === undefined ? provider : model] })
        }
      }
      return issues.length > 0 ? { issues } : { value: config }
    },
  },
}

/**
 * The memory folder for a configuration.
 * @param config - plugin options.
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns the absolute folder.
 */
export function memoryRoot(config: Pick<Config, 'root'>, env: NodeJS.ProcessEnv = process.env): string {
  return config.root === undefined ? defaultMemoryRoot(env) : resolve(expandHome(config.root))
}

/** What the consolidation Agent writes; its other files are inputs. */
const AGENT_FILES = ['MEMORY.md', 'memory_summary.md', 'skills'] as const

/** A model route. */
interface Route {
  readonly provider: string
  readonly model: string
}

/** The text of one extraction reply and how the model ended it. */
interface ModelReply {
  readonly text: string
  readonly finishReason: string | undefined
}

/** An extraction whose reply came back but held no usable JSON object; the reply is kept for diagnosis. */
class ExtractionFailure extends Error {
  /** The reply, secrets redacted. */
  readonly reply: string
  /** How the model ended the reply. */
  readonly finishReason: string | undefined

  /**
   * @param message - what failed.
   * @param reply - the unusable reply.
   */
  constructor(message: string, reply: Pick<ExtractionFailure, 'finishReason'> & { readonly text: string }) {
    super(message)
    this.name = 'ExtractionFailure'
    this.reply = reply.text
    this.finishReason = reply.finishReason
  }
}

/**
 * Split failure records into Sessions waiting for a retry and Sessions waiting for new activity.
 * @param failures - every failure record.
 * @param maxAttempts - failed attempts after which extraction stops.
 * @returns both counts.
 */
function countFailures(failures: readonly FailureRecord[], maxAttempts: number): { readonly failing: number; readonly gaveUp: number } {
  const gaveUp = failures.filter(failure => failureGaveUp(failure, maxAttempts)).length
  return { failing: failures.length - gaveUp, gaveUp }
}

/** A Session the extraction may take, with its last activity. */
interface Candidate {
  readonly header: SessionHeader
  readonly updatedAt: number
}

/**
 * Whether a Session takes part in memory: ordinary top-level Sessions do; subagents, side
 * conversations, and the consolidation Agent's own Sessions (working in the memory folder) do not.
 * @param header - the Session header.
 * @param root - the memory folder.
 * @returns whether it does.
 */
export function takesPartInMemory(header: Pick<SessionHeader, 'origin' | 'cwd'>, root: string): boolean {
  // A header read back from the session index carries `origin: null` for an ordinary Session.
  return (header.origin ?? undefined) === undefined && header.cwd !== root
}

/**
 * Register the memory read path, the background passes, and the `tui-memory` command.
 * @param ctx - Host context.
 * @param config - plugin options.
 */
export function apply(ctx: Context, config: Config = DEFAULTS): void {
  const root = memoryRoot(config)
  const paths = memoryPaths(root)
  const hostId = newHostId()
  const lifetime = new AbortController()
  let ready: Promise<void> | undefined
  let pass: Promise<void> | undefined
  let lastExtraction: MemoryPassReport | undefined
  /** Last activity of Sessions with no list metadata, read from their logs: id → [activity, read at]. */
  const coldActivity = new Map<string, readonly [number, number]>()
  let summaryCache: { readonly mtimeMs: number; readonly text: string } | undefined

  const prepare = (): Promise<void> => {
    ready ??= ensureMemoryRoot(paths, config.codexRoot === '' ? undefined : expandHome(config.codexRoot)).then((imported) => {
      if (imported) ctx.logger.info(`tui-memory: imported codex memories from ${config.codexRoot}`)
    }).catch((error: unknown) => {
      // The next request tries again: git or the disk may be back by then.
      ready = undefined
      throw error
    })
    return ready
  }

  /** The summary new Sessions get; a file without its `v1` first line counts as none. */
  const readSummary = async (): Promise<string | undefined> => {
    let text: string
    try {
      const { mtimeMs } = await stat(paths.summary)
      text = summaryCache?.mtimeMs === mtimeMs ? summaryCache.text : await readFile(paths.summary, 'utf8')
      summaryCache = { mtimeMs, text }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    return text.split('\n')[0]?.trim() === 'v1' ? text : undefined
  }

  if (config.injectSummary) {
    ctx.on('agent/pre-step', async ({ agent, step }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || step !== 1 || decision.messages.length === 0) return decision
      if (!takesPartInMemory(agent.session.header, root)) return decision
      if (agent.session.deriveMessages().some(message => message.source.kind === name)) return decision
      let summary: string | undefined
      try {
        summary = await readSummary()
      } catch (error) {
        ctx.logger.warn(`tui-memory: cannot read ${paths.summary}: ${String(error)}`)
        return decision
      }
      if (summary === undefined) return decision
      const text = readPathText(root, boundSummary(summary, config.maxSummaryChars))
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
            source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
          }),
        ],
      }
    })
  }

  ctx.on('tools/result', (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => {
    if (result.isError || exec.name !== 'read' || typeof exec.arguments !== 'object' || exec.arguments === null) return
    const path = 'file_path' in exec.arguments && typeof exec.arguments.file_path === 'string' ? exec.arguments.file_path : undefined
    const file = path === undefined ? undefined : countedMemoryFile(root, path)
    if (file === undefined) return
    void appendUsage(paths, hostId, file, Date.now()).catch((error: unknown) => {
      ctx.logger.warn(`tui-memory: cannot record a memory read: ${String(error)}`)
    })
  })

  const lastPromptAt = (header: SessionHeader): number | undefined => {
    const live = ctx.sessions.get(header.id)
    if (live !== undefined) return ctx.sessionQuery.getListMetadata(live).lastPromptAt ?? undefined
    const cached = ctx.get('sessionProjections')?.getProjectionsFromCache(header, ['sessionListMetadata'])
    return cached?.values.sessionListMetadata?.lastPromptAt ?? undefined
  }

  /** A Session's last activity: its latest prompt, else (cache miss) its last logged event. */
  const activityOf = async (header: SessionHeader, now: number): Promise<number> => {
    const prompt = lastPromptAt(header)
    if (prompt !== undefined) return Math.max(prompt, header.createdAt)
    const known = coldActivity.get(header.id)
    if (known !== undefined && now - known[1] < config.minIdleHours * 3_600_000) return known[0]
    const log = await ctx.sessionQuery.readSession(header.id)
    const activity = log.events.reduce((latest, event) => Math.max(latest, event.time), header.createdAt)
    coldActivity.set(header.id, [activity, now])
    return activity
  }

  const excludedCwds = config.excludeCwdPatterns.map(pattern => new RegExp(pattern, 'u'))
  const candidates = async (now: number, signal: AbortSignal): Promise<Candidate[]> => {
    const oldest = now - config.maxSessionAgeDays * 86_400_000
    const idleBefore = now - config.minIdleHours * 3_600_000
    const found: Candidate[] = []
    for (const record of await ctx.sessionQuery.listSessions(signal)) {
      signal.throwIfAborted()
      const { header } = record
      if (!takesPartInMemory(header, root) || ctx.agents.get(header.id)?.status === 'running') continue
      if (excludedCwds.some(pattern => header.cwd !== undefined && pattern.test(header.cwd))) continue
      let updatedAt: number
      try {
        updatedAt = await activityOf(header, now)
      } catch (error) {
        ctx.logger.warn(`tui-memory: cannot read Session ${header.id}: ${String(error)}`)
        continue
      }
      if (updatedAt < oldest || updatedAt > idleBefore) continue
      const existing = await readStage1(paths, header.id)
      if (existing !== undefined && existing.sourceUpdatedAt >= updatedAt) continue
      const failure = await readFailure(paths, header.id)
      if (failure !== undefined && !failureAllowsRetry(failure, updatedAt, now, config.maxExtractAttempts)) continue
      found.push({ header, updatedAt })
    }
    return found.sort((left, right) => right.updatedAt - left.updatedAt)
  }

  const resolveExtractRoute = async (): Promise<Route | undefined> => {
    if (config.extractProvider !== undefined && config.extractModel !== undefined) {
      return { provider: config.extractProvider, model: config.extractModel }
    }
    const fallback = ctx.get('agentDefaultModel')?.currentSelection()
    const providers = ctx.llm.listProviders().map(provider => provider.id)
      .sort((left, right) => Number(right === fallback?.provider) - Number(left === fallback?.provider))
    for (const provider of providers) {
      let models
      try {
        models = await ctx.llm.listModels(provider)
      } catch (error) {
        // A provider that cannot list its models is passed over.
        void error
        continue
      }
      const match = models.find(model => model.id === config.extractModelSuffix || model.id.endsWith(`/${config.extractModelSuffix}`))
      if (match !== undefined) return { provider, model: match.id }
    }
    return fallback === undefined ? undefined : { provider: fallback.provider, model: fallback.model }
  }

  type Leased<T> = { readonly held: false } | { readonly held: true; readonly value: T }
  interface HeldLease {
    /** Aborts when the plugin unloads or another Host took the lease over. */
    readonly signal: AbortSignal
    /** @returns whether this Host still has the lease; asked before shared files are changed. */
    holds(): Promise<boolean>
    /** Throws unless the work may go on. */
    check(): Promise<void>
  }
  /** Run work under a lease; work that lost it to another Host ends as not held. */
  const withLease = async <T>(path: string, work: (lease: HeldLease) => Promise<T>): Promise<Leased<T>> => {
    const lease: Lease | undefined = await acquireLease(path, hostId, config.leaseTtlMs)
    if (lease === undefined) return { held: false }
    const lost = new AbortController()
    const state = { takenOver: false }
    const signal = AbortSignal.any([lifetime.signal, lost.signal])
    const holds = async (): Promise<boolean> => {
      if (state.takenOver) return false
      if (await lease.renew()) return true
      state.takenOver = true
      lost.abort(new Error('the lease was taken over'))
      return false
    }
    const check = async (): Promise<void> => {
      await holds()
      signal.throwIfAborted()
    }
    const timer = setInterval(() => {
      holds().catch((error: unknown) => { lost.abort(error) })
    }, Math.max(1_000, Math.floor(config.leaseTtlMs / 3)))
    try {
      return { held: true, value: await work({ signal, holds, check }) }
    } catch (error) {
      if (state.takenOver && !lifetime.signal.aborted) return { held: false }
      throw error
    } finally {
      clearInterval(timer)
      await lease.release()
    }
  }

  const extractOne = async (candidate: Candidate, route: Route, signal: AbortSignal): Promise<'stored' | 'empty' | 'skipped'> => {
    const { header } = candidate
    const outcome = await withLease(join(paths.claims, `${sessionFileName(header.id)}.json`), async (lease) => {
      // Another Host may have finished this Session while the lease was free.
      const existing = await readStage1(paths, header.id)
      if (existing !== undefined && existing.sourceUpdatedAt >= candidate.updatedAt) return 'skipped' as const
      const log = await ctx.sessionQuery.readSession(header.id)
      const updatedAt = log.events.reduce((latest, event) => Math.max(latest, event.time), candidate.updatedAt)
      const transcript = renderTranscript(log.events, { maxChars: config.maxInputChars, maxToolChars: config.maxToolChars })
      const title = (await ctx.sessionQuery.readTitle(header.id).catch(() => undefined))?.title
      let output = { rawMemory: '', summary: '', slug: '' }
      if (transcript.length >= config.minTranscriptChars) {
        const timeout = AbortSignal.any([signal, lease.signal, AbortSignal.timeout(config.extractTimeoutMs)])
        const reply = await callModel(route, extractionInput({ id: header.id, cwd: header.cwd, title }, redactSecrets(transcript)), timeout)
        const parsed = parseExtractionOutput(reply.text)
        if (parsed === undefined) {
          throw new ExtractionFailure('the extraction model did not return the JSON object', { text: redactSecrets(reply.text), finishReason: reply.finishReason })
        }
        output = parsed
      }
      const record: Stage1Record = {
        version: 1,
        sessionId: header.id,
        cwd: header.cwd,
        sourceUpdatedAt: updatedAt,
        generatedAt: Date.now(),
        rawMemory: redactSecrets(output.rawMemory),
        summary: redactSecrets(output.summary),
        slug: output.slug,
        usageCount: existing?.usageCount ?? 0,
        lastUsage: existing?.lastUsage ?? null,
      }
      await lease.check()
      await writeStage1(paths, record)
      await clearFailure(paths, header.id)
      return record.rawMemory === '' ? 'empty' as const : 'stored' as const
    })
    return outcome.held ? outcome.value : 'skipped'
  }

  const callModel = async (route: Route, input: string, signal: AbortSignal): Promise<ModelReply> => {
    const call = await ctx.llm.prepareCall(
      { provider: route.provider, model: route.model, maxTokens: config.extractMaxTokens },
      signal,
      (controls, model) => {
        const effort = model.reasoning?.efforts[0]?.id
        return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
      },
    )
    const assembler = new BlockAssembler()
    let finishReason: string | undefined
    for await (const chunk of call.stream({
      ...call.config,
      system: EXTRACTION_SYSTEM,
      messages: [createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } })],
      purpose: 'tui-memory-extraction',
      signal,
    })) {
      assembler.push(chunk)
      if (chunk.type === 'finish') finishReason = chunk.reason.kind
    }
    return { text: extractTextContent(assembler.blocks(), { separator: '\n' }), finishReason }
  }

  const extract = async (signal: AbortSignal): Promise<MemoryPassReport> => {
    const now = Date.now()
    const found = (await candidates(now, signal)).slice(0, config.maxSessionsPerRun)
    if (found.length === 0) return { at: Date.now(), outcome: 'ok', detail: 'no Session waiting for extraction' }
    const route = await resolveExtractRoute()
    if (route === undefined) return { at: Date.now(), outcome: 'failed', detail: 'no model route for extraction' }
    const counts = { stored: 0, empty: 0, skipped: 0, failed: 0 }
    const queue = [...found]
    const worker = async (): Promise<void> => {
      for (let candidate = queue.shift(); candidate !== undefined; candidate = queue.shift()) {
        signal.throwIfAborted()
        try {
          counts[await extractOne(candidate, route, signal)] += 1
        } catch (error) {
          if (signal.aborted) throw error
          counts.failed += 1
          const message = error instanceof Error ? error.message : String(error)
          const failure = await recordFailure(paths, {
            sessionId: candidate.header.id,
            error: message,
            // The same clock for every kind of failure, so attempts add up until the Session has new activity.
            sourceUpdatedAt: candidate.updatedAt,
            reply: error instanceof ExtractionFailure ? error.reply : undefined,
            finishReason: error instanceof ExtractionFailure ? error.finishReason : undefined,
          }, Date.now())
          const end = failureGaveUp(failure, config.maxExtractAttempts) ? '; no retry until the Session has new activity' : ''
          ctx.logger.warn(`tui-memory: extraction of ${candidate.header.id} failed (attempt ${String(failure.attempts)}/${String(config.maxExtractAttempts)}${end}): ${failure.error}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(config.concurrency, found.length) }, worker))
    return {
      at: Date.now(),
      outcome: counts.failed > 0 && counts.stored + counts.empty === 0 ? 'failed' : 'ok',
      detail: `${route.provider}/${route.model}: ${String(counts.stored)} extracted, ${String(counts.empty)} with nothing to keep, ${String(counts.skipped)} taken by another Host, ${String(counts.failed)} failed`,
    }
  }

  const runConsolidationAgent = async (task: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted()
    // An Agent created here records no model selection, so it needs an explicit route.
    const route: AgentOptions | undefined = config.consolidateProvider !== undefined && config.consolidateModel !== undefined
      ? { provider: config.consolidateProvider, model: config.consolidateModel }
      : ctx.get('agentDefaultModel')?.currentSelection()
    if (route === undefined) throw new Error('no model route for consolidation')
    // An Agent created here gets no tools of its own; the default preset gives it the ones Web Sessions have.
    const presets = ctx.get('agentPresets')
    if (presets === undefined) throw new Error('no agent preset registry to give the consolidation agent its tools')
    const preset = (await presets.resolve()).id
    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    let ended: TurnEndReason | undefined
    const stopWatching = ctx.on('session/event', (session, event) => {
      if (session.header.id === sessionId && event.type === 'turn/end') ended = event.data.reason
    })
    try {
      const handle: AgentHandle = await ctx.agents.create({
        sessionId,
        meta: { cwd: root, agentPreset: preset },
        agentOptions: route,
        setup: async (agentCtx) => { await presets.mount(agentCtx, preset) },
      })
      try {
        const { agent } = handle
        const stop = (): void => { agent.cancel({ kind: 'user' }) }
        signal.addEventListener('abort', stop, { once: true })
        const timer = setTimeout(stop, config.consolidationTimeoutMs)
        try {
          signal.throwIfAborted()
          agent.followup(createUserMessage({
            content: [{ type: 'text', text: task }],
            source: { kind: 'user' },
          }))
          await settled(agent)
        } finally {
          clearTimeout(timer)
          signal.removeEventListener('abort', stop)
        }
        signal.throwIfAborted()
      } finally {
        await handle.dispose()
      }
    } finally {
      stopWatching()
    }
    if (ended?.kind !== 'completed') {
      const detail = ended === undefined ? 'no turn ended'
        : ended.kind === 'error' ? `error: ${ended.error.message}` : ended.kind
      throw new Error(`the consolidation agent did not finish its turn (${detail})`)
    }
  }

  /** The two files a consolidation must rewrite, read together to see whether it did. */
  const memoryText = async (): Promise<string> => {
    const read = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '')
    return `${await read(paths.handbook)}\u0000${await read(paths.summary)}`
  }

  /**
   * Condense the last blocks of MEMORY.md when it is over its bound and no trim started within the interval.
   * Runs only on a folder that matches its baseline, which a failed trim puts back.
   */
  const trim = async (now: number, lease: HeldLease): Promise<MemoryPassReport | undefined> => {
    const handbook = await readFile(paths.handbook, 'utf8').catch(() => '')
    const size = Buffer.byteLength(handbook)
    if (size <= config.memoryBytes || (await readSummary()) === undefined) return undefined
    const last = (await readJson<{ readonly at: number }>(paths.trimReport))?.at ?? 0
    if (now - last < config.trimIntervalHours * 3_600_000) return undefined
    const target = Math.max(config.memoryBytes, size - config.trimStepBytes)
    const blocks = trimBlocks(handbookBlocks(handbook), size - target)
    if (blocks.length === 0) {
      const detail = `nothing new; MEMORY.md has ${String(size)} bytes, over ${String(config.memoryBytes)}, but no "# Task Group:" block to trim`
      return { at: Date.now(), outcome: 'ok', detail }
    }
    await lease.check()
    await writeWhole(paths.trimReport, `${JSON.stringify({ at: now })}\n`)
    const tree = await stagedTree(root)
    try {
      await runConsolidationAgent(trimTask(root, size, target, blocks), lease.signal)
      if ((await readSummary()) === undefined) throw new Error('memory_summary.md is missing or does not start with v1')
      const after = Buffer.byteLength(await readFile(paths.handbook, 'utf8').catch(() => ''))
      if (after >= size) throw new Error(`the trim agent left MEMORY.md at ${String(after)} bytes (was ${String(size)})`)
      await lease.check()
      await commitBaseline(root, tree, AGENT_FILES, `Trim MEMORY.md (${String(size)} -> ${String(after)} bytes)`)
      const over = after > config.memoryBytes ? `; still over ${String(config.memoryBytes)}, the next trim is due in ${String(config.trimIntervalHours)}h` : ''
      return { at: Date.now(), outcome: 'ok', detail: `trimmed MEMORY.md from ${String(size)} to ${String(after)} bytes${over}` }
    } catch (error) {
      if (await lease.holds()) await restoreStaged(root, tree, AGENT_FILES)
      throw error
    }
  }

  const consolidate = async (): Promise<MemoryPassReport> => {
    const outcome = await withLease(paths.phase2Lock, async (lease) => {
      const now = Date.now()
      const usage = await drainUsage(paths)
      const records = await readAllStage1(paths)
      const updated = records.map((record) => {
        const read = usage.get(`rollout_summaries/${summaryFileName(record)}`)
        if (read === undefined) return record
        return { ...record, usageCount: record.usageCount + read.count, lastUsage: Math.max(record.lastUsage ?? 0, read.last) }
      })
      await lease.check()
      for (const [index, record] of updated.entries()) if (record !== records[index]) await writeStage1(paths, record)
      const selected = selectForConsolidation(updated, { maxMemories: config.maxMemories, maxUnusedDays: config.maxUnusedDays }, now)
      await lease.check()
      await syncInputs(paths, selected)
      const diff = await stagedDiff(root)
      if (diff === '') {
        const trimmed = await trim(now, lease)
        return trimmed ?? { at: Date.now(), outcome: 'ok' as const, detail: `nothing new; ${String(selected.length)} Sessions in memory` }
      }
      const tree = await stagedTree(root)
      const mode = (await readSummary()) === undefined ? 'init' as const : 'incremental' as const
      const shown = diff.length <= config.maxDiffChars
        ? diff
        : `${diff.slice(0, config.maxDiffChars)}\n\n[... diff cut at ${String(config.maxDiffChars)} characters; run \`git diff --cached\` here for the rest ...]\n`
      await writeWhole(paths.diff, shown)
      try {
        const before = await memoryText()
        await runConsolidationAgent(consolidationTask(root, mode, config.summaryBytes, config.memoryBytes), lease.signal)
        if ((await readSummary()) === undefined) throw new Error('memory_summary.md is missing or does not start with v1')
        if (await memoryText() === before) throw new Error('the consolidation agent changed neither MEMORY.md nor memory_summary.md')
        await lease.check()
      } catch (error) {
        // The inputs stay changed, so the next pass tries again from the same memory.
        if (await lease.holds()) {
          await restoreStaged(root, tree, AGENT_FILES)
          await rm(paths.diff, { force: true })
        }
        throw error
      }
      await rm(paths.diff, { force: true })
      await commitBaseline(root, tree, AGENT_FILES, `Consolidate ${String(selected.length)} Sessions (${mode})`)
      return { at: Date.now(), outcome: 'ok' as const, detail: `consolidated ${String(selected.length)} Sessions (${mode})` }
    })
    const report: MemoryPassReport = outcome.held
      ? outcome.value
      : { at: Date.now(), outcome: 'skipped', detail: 'another Host is consolidating' }
    if (report.outcome !== 'skipped') await writeWhole(paths.phase2Report, `${JSON.stringify(report)}\n`)
    return report
  }

  const runPass = (): Promise<void> => {
    pass ??= (async () => {
      try {
        await prepare()
        lastExtraction = await extract(lifetime.signal)
        ctx.logger.info(`tui-memory: extraction ${lastExtraction.outcome}: ${lastExtraction.detail}`)
        const consolidation = await consolidate()
        ctx.logger.info(`tui-memory: consolidation ${consolidation.outcome}: ${consolidation.detail}`)
      } catch (error) {
        if (lifetime.signal.aborted) return
        const detail = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`tui-memory: pass failed: ${detail}`)
        const report: MemoryPassReport = { at: Date.now(), outcome: 'failed', detail }
        await writeWhole(paths.phase2Report, `${JSON.stringify(report)}\n`).catch(() => undefined)
      } finally {
        pass = undefined
      }
    })()
    return pass
  }

  const status = async (): Promise<MemoryStatus> => {
    await prepare()
    const records = await readAllStage1(paths)
    const consolidation = await readJson<MemoryPassReport>(paths.phase2Report)
    const holder = await leaseHolder(paths.phase2Lock, Date.now())
    const raw = await readFile(paths.rawMemories, 'utf8').catch(() => '')
    return {
      root,
      hasSummary: (await readSummary()) !== undefined,
      extracted: records.filter(record => record.rawMemory !== '').length,
      selected: raw.split('\n').filter(line => line.startsWith('## Session ')).length,
      pendingNotes: await countPendingNotes(paths),
      ...countFailures(await readAllFailures(paths), config.maxExtractAttempts),
      running: pass !== undefined || holder === hostId,
      extraction: lastExtraction,
      consolidation,
    }
  }

  const handle = async (request: MemoryCommandRequest): Promise<MemoryStatus> => {
    switch (request.op) {
      case 'status':
        return status()
      case 'run':
        void runPass()
        return status()
      case 'note':
        await prepare()
        await writeNote(paths, request.text, Date.now())
        return status()
    }
  }

  ctx.effect(function* () {
    // Teardown runs last-in first-out: the command goes first, then running work stops and settles.
    yield async () => {
      lifetime.abort(new Error('tui-memory unloaded'))
      await pass
    }
    if (config.background) {
      const delay = process.env[OWNED_HOST_ENV] === '1' ? config.ownedHostStartDelayMs : config.startDelayMs
      let interval: NodeJS.Timeout | undefined
      const start = setTimeout(() => {
        void runPass()
        interval = setInterval(() => { void runPass() }, config.intervalMs)
        interval.unref()
      }, delay)
      start.unref()
      yield () => {
        clearTimeout(start)
        clearInterval(interval)
      }
    }
    yield ctx.commands.register({
      definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-tui-memory'),
      name: MEMORY_COMMAND,
      description: 'Show memory status, run a memory pass, or add a memory note (used by dsh tui)',
      recordInput: false,
      handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
        const request = parseMemoryCommandRequest(invocation.rawInput.trim())
        if (request === undefined) return { kind: 'error', text: 'invalid tui-memory request' }
        try {
          return { kind: 'success', text: JSON.stringify(await handle(request)) }
        } catch (error: unknown) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
        }
      },
    })
  }, `${MEMORY_COMMAND} lifecycle`)
}

/**
 * Wait until an Agent has taken its queued message and gone idle again.
 * @param agent - the Agent.
 */
async function settled(agent: Agent): Promise<void> {
  // The followup wakes the driver on a later tick; wait for it to leave idle before waiting for idle.
  for (let waited = 0; agent.status === 'idle' && waited < 5_000; waited += 50) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await agent.whenIdle()
}

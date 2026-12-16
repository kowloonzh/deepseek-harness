/** The `tui-memory` Host plugin loaded through a Web profile overlay: extraction, consolidation, injection, notes. */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { MEMORY_COMMAND } from '../src/memory.ts'
import type { MemoryCommandRequest, MemoryStatus } from '../src/memory.ts'
import { MEMORY_ENTRY, entryBlock } from '../src/suggest.ts'

function text(value: string, finish: 'stop' | 'max-tokens' = 'stop'): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: value },
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } },
    { type: 'finish', reason: { kind: finish } },
  ]
}

const HANDBOOK = [
  '# Task Group: recent work',
  'scope: the latest tasks',
  '- keep me',
  '',
  '# Task Group: old one-off check',
  'scope: a finished check',
  `- ${'old detail '.repeat(40)}`,
  '',
].join('\n')

function requestText(options: GenerateOptions): string {
  return options.messages.map(message => typeof message.content === 'string'
    ? message.content
    : extractTextContent(message.content, { separator: '\n' })).join('\n')
}

/** Answers extraction calls with a memory, consolidation turns by writing the summary, and others with a plain reply. */
class MemoryModel extends LlmAdapter {
  readonly conversation: string[] = []
  extractions = 0
  /** Tool names the last consolidation request offered. */
  consolidationTools: string[] = []
  /** Task texts of trim turns. */
  readonly trimTasks: string[] = []

  constructor(private readonly root: string) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const input = requestText(options)
    if (options.purpose === 'tui-memory-extraction') {
      this.extractions += 1
      if (options.model === 'garbled') {
        yield * text('{"raw_memory": "cut off token=abcdef123456', 'max-tokens')
        return
      }
      yield * text(JSON.stringify({
        rollout_summary: 'The user set up pnpm.',
        raw_memory: '---\ndescription: pnpm setup\n---\n- the user prefers pnpm token=abcdef123456',
        rollout_slug: 'pnpm-setup',
      }))
      return
    }
    if (input.includes('trim step of an agent memory system')) {
      // Only the first turn holds the task; later requests carry tool results.
      if (this.trimTasks.length === 0 || !input.startsWith(this.trimTasks.at(-1) ?? '')) this.trimTasks.push(input)
      if (options.model === 'trim-grow') {
        await mkdir(join(this.root, 'skills', 'stray'), { recursive: true })
        await writeFile(join(this.root, 'skills', 'stray', 'SKILL.md'), 'stray\n')
        await writeFile(join(this.root, 'MEMORY.md'), `${HANDBOOK}- more\n`)
      } else {
        await writeFile(join(this.root, 'MEMORY.md'), HANDBOOK.split('# Task Group: old')[0] ?? '')
      }
      yield * text('trimmed')
      return
    }
    if (input.includes('consolidation step of an agent memory system')) {
      this.consolidationTools = (options.tools ?? []).map(tool => tool.name)
      if (options.model === 'broken') throw new Error('consolidation model down')
      if (options.model === 'half') {
        await writeFile(join(this.root, 'memory_summary.md'), '## no version line\n')
        await writeFile(join(this.root, 'MEMORY.md'), 'half\n')
        yield * text('stopped early')
        return
      }
      if (options.model === 'takeover') {
        await writeFile(join(this.root, 'MEMORY.md'), 'written by the other Host\n')
        await writeFile(join(this.root, '.state', 'phase2.lock'), JSON.stringify({ owner: 'other-host', expiresAt: Date.now() + 600_000 }))
        yield * text('late')
        return
      }
      if (options.model === 'idle') {
        yield * text('nothing to do')
        return
      }
      await writeFile(join(this.root, 'memory_summary.md'), 'v1\n## User preferences\n- prefers pnpm\n')
      await writeFile(join(this.root, 'MEMORY.md'), '# Task Group: tooling\n- prefers pnpm\n')
      yield * text('consolidated')
      return
    }
    this.conversation.push(input)
    yield * text('ok')
  }
}

async function converse(agent: Agent, prompt: string): Promise<void> {
  const idle = new Promise<void>((done) => {
    const poll = setInterval(() => {
      if (agent.status === 'running') {
        clearInterval(poll)
        void agent.whenIdle().then(done)
      }
    }, 5)
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  await idle
}

type Scaffold = Awaited<ReturnType<typeof launchWebScaffold>>

interface MemoryHost {
  readonly ctx: Scaffold['ctx']
  readonly root: string
  readonly model: MemoryModel
  readonly first: Agent
  readonly agentOptions: { readonly provider: string; readonly model: string }
  readonly command: (request: MemoryCommandRequest) => Promise<MemoryStatus>
}

/** Boot the Web profile with the plugin on a temporary folder, a mock model, and one Agent to run commands as. */
async function withMemoryHost(
  consolidateModel: string,
  sessionId: string,
  body: (host: MemoryHost) => Promise<void>,
  options: { readonly extractModel?: string; readonly config?: Readonly<Record<string, string>>; readonly cwd?: string } = {},
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-memory-'))
  const root = join(directory, 'memory')
  const overlay = join(directory, 'memory.overlay.yml')
  const block = entryBlock(resolve(import.meta.dirname, '../src/host/memory.ts'), MEMORY_ENTRY).split('\n')
  const settings = new Map<string, string>([
    ['root', JSON.stringify(root)],
    ['background', 'false'],
    ['codexRoot', '""'],
    ['minIdleHours', '0'],
    ['minTranscriptChars', '1'],
    ['excludeCwdPatterns', '[]'],
    ['extractProvider', 'memory-mock'],
    ['extractModel', options.extractModel ?? 'extract'],
    ['consolidateProvider', 'memory-mock'],
    ['consolidateModel', consolidateModel],
  ])
  for (const [key, value] of Object.entries(options.config ?? {})) settings.set(key, value)
  const config = ['      config:', ...[...settings].map(([key, value]) => `        ${key}: ${value}`)]
  await writeFile(overlay, [...block.slice(0, 4), ...config, ...block.slice(4)].join('\n'))
  const scaffold = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
  try {
    const { ctx } = scaffold
    const model = new MemoryModel(root)
    const registration = ctx.llm.registerAdapter(['memory-mock'], model)
    const agentOptions = { provider: 'memory-mock', model: 'chat' }
    const meta = options.cwd === undefined ? {} : { meta: { cwd: options.cwd } }
    const first = (await ctx.agents.create({ sessionId: brandString<SessionId>(sessionId), agentOptions, ...meta })).agent
    const command = async (request: MemoryCommandRequest): Promise<MemoryStatus> => {
      const execution = await ctx.commands.execute(first, `/${MEMORY_COMMAND} ${JSON.stringify(request)}`, [], new AbortController().signal)
      if (execution?.result.kind !== 'success') throw new Error(`command failed: ${JSON.stringify(execution?.result)}`)
      return JSON.parse(execution.result.text ?? '') as MemoryStatus
    }
    try {
      await body({ ctx, root, model, first, agentOptions, command })
    } finally {
      registration()
    }
  } finally {
    await scaffold.close()
    await rm(directory, { recursive: true, force: true })
  }
}

describe('tui-memory Host plugin', () => {
  it('extracts an idle Session, consolidates it, and gives the summary to the next Session', async () => {
    await withMemoryHost('consolidate', 'session-memory-first', async ({ ctx, root, model, first, agentOptions, command }) => {
      await converse(first, 'set up pnpm for this repository')
      expect(model.conversation.at(-1)).not.toContain('MEMORY_SUMMARY BEGINS')
      expect(await command({ op: 'status' })).toMatchObject({ root, hasSummary: false, extracted: 0 })

      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toMatch(/^consolidated 1 Sessions \(init\)$/u)
      const status = await command({ op: 'status' })
      expect(status).toMatchObject({ hasSummary: true, extracted: 1, selected: 1, failing: 0, running: false })
      expect(status.extraction?.detail).toContain('1 extracted')
      expect(model.extractions).toBe(1)
      const summaries = await readdir(join(root, 'rollout_summaries'))
      expect(summaries).toHaveLength(1)
      expect(await readFile(join(root, 'raw_memories.md'), 'utf8')).toContain('token=[REDACTED_SECRET]')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim().split('\n'))
        .toEqual(['Consolidate 1 Sessions (init)', 'Start memory'])
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toBe('')

      // Nothing changed since: the next pass neither extracts again nor starts a consolidation agent.
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toMatch(/^nothing new/u)
      expect(model.extractions).toBe(1)

      const second = (await ctx.agents.create({ sessionId: brandString<SessionId>('session-memory-second'), agentOptions })).agent
      await converse(second, 'which package manager?')
      const injected = model.conversation.at(-1) ?? ''
      expect(injected).toContain('========= MEMORY_SUMMARY BEGINS =========')
      expect(injected).toContain('- prefers pnpm')
      expect(injected).toContain(root)
      await converse(second, 'thanks')
      expect(model.conversation.at(-1)?.split('MEMORY_SUMMARY BEGINS')).toHaveLength(2)

      expect((await command({ op: 'note', text: 'always run tests with vitest' })).pendingNotes).toBe(1)
      expect((await ctx.commands.execute(first, `/${MEMORY_COMMAND} {"op":"drop"}`, [], new AbortController().signal))?.result.kind)
        .toBe('error')
    })
  }, 90_000)

  it('keeps the baseline and reports a failure when the consolidation turn ends in an error', async () => {
    await withMemoryHost('broken', 'session-memory-broken', async ({ root, first, command }) => {
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect((await command({ op: 'status' })).consolidation?.detail).toContain('did not finish its turn (error')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim()).toBe('Start memory')
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toContain('raw_memories.md')
    })
  }, 90_000)

  it('keeps the baseline when the consolidation agent finishes without changing the memory', async () => {
    await withMemoryHost('idle', 'session-memory-idle', async ({ root, first, command }) => {
      // A summary from before the first pass, as an import leaves one, becomes part of the baseline.
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect((await command({ op: 'status' })).consolidation?.detail).toContain('changed neither MEMORY.md nor memory_summary.md')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim()).toBe('Start memory')
      expect(await readFile(join(root, 'memory_summary.md'), 'utf8')).toBe('v1\n- imported\n')
    })
  }, 90_000)

  it('puts the memory back when the consolidation agent leaves an unusable summary', async () => {
    await withMemoryHost('half', 'session-memory-half', async ({ ctx, root, model, first, agentOptions, command }) => {
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect(await readFile(join(root, 'memory_summary.md'), 'utf8')).toBe('v1\n- imported\n')
      await expect(readFile(join(root, 'MEMORY.md'), 'utf8')).rejects.toThrow('ENOENT')

      // A summary without its version line, however it got there, is not given to new Sessions.
      await writeFile(join(root, 'memory_summary.md'), 'edited without the first line\n')
      expect((await command({ op: 'status' })).hasSummary).toBe(false)
      const second = (await ctx.agents.create({ sessionId: brandString<SessionId>('session-memory-half-second'), agentOptions })).agent
      await converse(second, 'which package manager?')
      expect(model.conversation.at(-1)).not.toContain('MEMORY_SUMMARY BEGINS')
    })
  }, 90_000)

  it('leaves the folder alone once another Host has taken the consolidation over', async () => {
    await withMemoryHost('takeover', 'session-memory-takeover', async ({ root, first, command }) => {
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(() => readFile(join(root, 'MEMORY.md'), 'utf8').catch(() => ''), { timeout: 30_000 }).toBe('written by the other Host\n')
      await expect.poll(async () => (await command({ op: 'status' })).running, { timeout: 30_000 }).toBe(false)
      expect(await readFile(join(root, 'MEMORY.md'), 'utf8')).toBe('written by the other Host\n')
      expect((await command({ op: 'status' })).consolidation).toBeUndefined()
      expect(await readdir(root)).toContain('phase2_workspace_diff.md')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim()).toBe('Start memory')
    })
  }, 90_000)

  it('works again after the memory folder could not be created, and reads past damaged state files', async () => {
    await withMemoryHost('consolidate', 'session-memory-retry', async ({ root, command }) => {
      await writeFile(root, 'a file in the way')
      await expect(command({ op: 'status' })).rejects.toThrow('command failed')
      await rm(root)
      await command({ op: 'status' })
      await writeFile(join(root, '.state', 'phase2.json'), '{')
      expect((await command({ op: 'status' })).consolidation).toBeUndefined()
    })
  }, 90_000)

  it('says when an oversized MEMORY.md has no block to trim', async () => {
    await withMemoryHost('trim', 'session-memory-no-blocks', async ({ root, model, command }) => {
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await writeFile(join(root, 'MEMORY.md'), 'free text\n'.repeat(20))
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toContain('no "# Task Group:" block to trim')
      expect(model.trimTasks).toEqual([])
    }, { config: { minTranscriptChars: '100000', memoryBytes: '50' } })
  }, 90_000)

  it('keeps an unusable extraction reply and stops retrying at the attempt limit', async () => {
    await withMemoryHost('consolidate', 'session-memory-garbled', async ({ root, model, first, command }) => {
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).gaveUp, { timeout: 30_000 }).toBe(1)
      const status = await command({ op: 'status' })
      expect(status).toMatchObject({ extracted: 0, failing: 0, gaveUp: 1 })
      expect(status.extraction?.detail).toContain('1 failed')
      const failures = join(root, '.state', 'failures')
      const failure = JSON.parse(await readFile(join(failures, 'session-memory-garbled.json'), 'utf8')) as Record<string, unknown>
      expect(failure).toMatchObject({ attempts: 1, finishReason: 'max-tokens', error: 'the extraction model did not return the JSON object' })
      expect(await readFile(join(failures, 'session-memory-garbled.reply.txt'), 'utf8')).toBe('{"raw_memory": "cut off token=[REDACTED_SECRET]')

      // At the limit, the Session waits for new activity rather than a retry.
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).running, { timeout: 30_000 }).toBe(false)
      expect(model.extractions).toBe(1)
    }, { extractModel: 'garbled', config: { maxExtractAttempts: '1' } })
  }, 90_000)

  it('keeps short Sessions out of memory without a model call', async () => {
    await withMemoryHost('consolidate', 'session-memory-short', async ({ model, first, command }) => {
      await converse(first, 'hi')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).extraction?.detail, { timeout: 30_000 })
        .toContain('1 with nothing to keep')
      expect(model.extractions).toBe(0)
    }, { config: { minTranscriptChars: '100000' } })
  }, 90_000)

  it('keeps Sessions in excluded folders out of memory without reading them', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-tui-memory-cwd-'))
    try {
      await withMemoryHost('consolidate', 'session-memory-excluded', async ({ model, first, command }) => {
        await converse(first, 'set up pnpm for this repository')
        await command({ op: 'run' })
        await expect.poll(async () => (await command({ op: 'status' })).extraction?.detail, { timeout: 30_000 })
          .toBe('no Session waiting for extraction')
        expect(model.extractions).toBe(0)
      }, { cwd, config: { excludeCwdPatterns: JSON.stringify([`^${tmpdir()}/`]) } })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 90_000)

  it('trims the last blocks of an oversized MEMORY.md once per interval', async () => {
    await withMemoryHost('trim', 'session-memory-trim', async ({ root, model, command }) => {
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await writeFile(join(root, 'MEMORY.md'), HANDBOOK)
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toMatch(/^trimmed MEMORY\.md from \d+ to \d+ bytes; still over 50,/u)
      expect(model.trimTasks).toHaveLength(1)
      expect(model.trimTasks[0]).toContain('line 5, ')
      expect(model.trimTasks[0]).toContain('# Task Group: old one-off check')
      expect(model.trimTasks[0]).not.toContain('# Task Group: recent work')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim().split('\n')[0]).toMatch(/^Trim MEMORY\.md \(\d+ -> \d+ bytes\)$/u)

      // Still over the bound, but the interval has not passed.
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 }).toMatch(/^nothing new/u)
      expect(model.trimTasks).toHaveLength(1)
    }, { config: { minTranscriptChars: '100000', memoryBytes: '50', trimStepBytes: '200' } })
  }, 90_000)

  it('puts the baseline back when a trim does not make MEMORY.md smaller', async () => {
    await withMemoryHost('trim-grow', 'session-memory-trim-grow', async ({ root, command }) => {
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await writeFile(join(root, 'MEMORY.md'), HANDBOOK)
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect((await command({ op: 'status' })).consolidation?.detail).toMatch(/^the trim agent left MEMORY\.md at \d+ bytes/u)
      expect(await readFile(join(root, 'MEMORY.md'), 'utf8')).toBe(HANDBOOK)
      await expect(readdir(join(root, 'skills'))).rejects.toThrow('ENOENT')
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toBe('')
    }, { config: { minTranscriptChars: '100000', memoryBytes: '100' } })
  }, 90_000)
})

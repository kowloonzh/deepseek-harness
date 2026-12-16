/**
 * Host plugin behind the TUI's self-paced `/loop`: the `loop_wakeup` tool, with which the model
 * books the next run of the loop or ends it.
 *
 * Each call replaces the calling Session's pending self-paced run with a one-shot Host Schedule
 * task that delivers the run text back to that Session after `delay_seconds`, or with nothing when
 * `stop` is set, so a Session never holds two pending wakeups. The new run keeps the prompt and the
 * end time of the run that books it, and stays paused when the replaced one was paused because the
 * TUI left the Session; past the end time nothing is booked. The TUI's own loop task writes and
 * the tool's run one after another per Session. The TUI writes this plugin into the Web profile
 * patch at the Host root; a root tool registration is inherited by every preset.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { ScheduleInputError } from '@deepseek-ai/dsh-schedule'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule'
import type { ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import {
  INVALID_LOOP_REQUEST,
  LOOP_COMMAND,
  LOOP_LIFETIME_MS,
  LOOP_STOPPED_STEER,
  LOOP_WAKEUP_TOOL,
  MAX_WAKEUP_SECONDS,
  MIN_WAKEUP_SECONDS,
  fitsBeforeEnd,
  isRepeatingTask,
  isSelfPacedTask,
  loopEndsAt,
  loopTasks,
  parseLoopCommandRequest,
  pauseSessionLoops,
  resumeSessionLoops,
  selfPacedRunOf,
  selfPacedRunRequest,
  sessionSchedules,
} from '../loop.ts'
import type { LoopCommandRequest, LoopDeleteResult, LoopScheduleApi, SelfPacedRun } from '../loop.ts'

/** Plugin name registered with the Loader. */
export const name = 'tui-loop'
/** Host services this plugin consumes; Schedule is resolved when present. */
export const inject = ['tools']

const DESCRIPTION = [
  'Book the next run of a /loop that has no fixed interval, or end that loop.',
  'Call it only while running a prompt that ends with the note that it runs in a /loop with no fixed interval, once at the end of each run.',
  'Never call it for a scheduled task or a /loop with a fixed interval: those repeat by themselves.',
  `The next run delivers the same prompt to this session after delay_seconds, clamped to ${String(MIN_WAKEUP_SECONDS)}-${String(MAX_WAKEUP_SECONDS)}.`,
  'Pick the delay from what you are waiting for: a short one while something changes quickly, a long one while nothing is expected soon.',
  'Booking replaces any run already booked; stop: true cancels it and ends the loop.',
  'A finished run is not a reason to stop: stop only when the end the prompt names has come, or when the user asks. A prompt that names no end keeps repeating.',
  'The loop ends 7 days after it started; after that nothing more is booked.',
].join(' ')

/** Model-visible result of one call. */
type WakeupResult =
  | { readonly scheduled: true; readonly delaySeconds: number; readonly runAt: string }
  | { readonly stopped: true }
  | { readonly code: 'subagent_session' | 'invalid_prompt' | 'fixed_loop' | 'loop_ended' | 'internal_error'; readonly message: string }

/**
 * Register the tool while the Host Schedule service is available.
 * @param ctx - Host root context with the tool registry.
 */
export function apply(ctx: Context): void {
  const inTurn = sessionQueue()
  ctx.inject(['schedule'], (child) => { registerWakeup(child, inTurn) })
  ctx.inject(['schedule', 'commands'], (child) => { registerLoopCommand(child, inTurn) })
}

/** Runs work on one Session's loops after the work already given for that Session. */
type SessionQueue = <T>(sessionId: SessionId, work: () => Promise<T>) => Promise<T>

function sessionQueue(): SessionQueue {
  const tails = new Map<SessionId, Promise<unknown>>()
  return async (sessionId, work) => {
    const before = tails.get(sessionId) ?? Promise.resolve()
    const run = before.then(work, work)
    tails.set(sessionId, run)
    try {
      return await run
    } finally {
      if (tails.get(sessionId) === run) tails.delete(sessionId)
    }
  }
}

/** What the current turn of a Session means for its self-paced loop. */
interface LoopTurn {
  /** The run the turn works on, until it has a `loop_wakeup` result or the user stops the loop. */
  readonly run: SelfPacedRun | undefined
  /** Whether the user stopped the loop during this turn. */
  readonly stopped: boolean
}

async function currentLoopTurn(agent: Agent): Promise<LoopTurn> {
  let run: SelfPacedRun | undefined
  let stopped = false
  const wakeups = new Set<string>()
  for (const event of await agent.session.readEvents()) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      run = undefined
      stopped = false
    } else if (event.type === 'user/message') {
      run = messageRun(event.data) ?? run
      stopped ||= isStopSteer(event.data)
    } else if (event.type === 'tool/call' && event.data.name === LOOP_WAKEUP_TOOL) {
      wakeups.add(event.data.callId)
    } else if (event.type === 'tool/result' && wakeups.has(event.data.message.toolCallId)) {
      run = undefined
    }
  }
  stopped ||= agent.inbox.nextStep.some(isStopSteer)
  return { run: stopped ? undefined : run, stopped }
}

/** The self-paced run still to finish: one queued for a later turn, else the one of the current turn. */
async function pendingSelfPacedRun(agent: Agent): Promise<SelfPacedRun | undefined> {
  const queued = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(messageRun).findLast(run => run !== undefined)
  return queued ?? (await currentLoopTurn(agent)).run
}

function messageRun(message: UserMessage): SelfPacedRun | undefined {
  return selfPacedRunOf(messageText(message))
}

function isStopSteer(message: UserMessage): boolean {
  return messageText(message) === LOOP_STOPPED_STEER
}

function messageText(message: UserMessage): string {
  return typeof message.content === 'string' ? message.content : extractTextContent(message.content, { separator: '\n' })
}

/**
 * Register {@link LOOP_COMMAND}: the TUI's loop task writes, made as the receiving Session so
 * Schedule sends that Session no change notice for them. Each request touches only tasks that
 * deliver to that Session; the result text is JSON.
 */
function registerLoopCommand(ctx: Context, inTurn: SessionQueue): void {
  ctx.effect(() => ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-tui-loop'),
    name: LOOP_COMMAND,
    description: 'Pause, resume, create, and delete /loop tasks of this session (used by dsh tui)',
    recordInput: false,
    handler: async (invocation): Promise<CommandResult> => {
      const request = parseLoopCommandRequest(invocation.rawInput.trim())
      if (request === undefined) return { kind: 'error', text: INVALID_LOOP_REQUEST }
      const sessionId = invocation.agent.session.id
      const signal = invocation.signal
      const api: LoopScheduleApi = {
        catalog: () => ctx.schedule.catalog(),
        create: request => ctx.schedule.create(request, sessionId, signal),
        setActive: async (id, active) => { await ctx.schedule.edit({ id, action: 'update', patch: { active } }, sessionId, signal) },
        remove: async (id) => { await ctx.schedule.edit({ id, action: 'delete' }, sessionId, signal) },
      }
      try {
        return { kind: 'success', text: JSON.stringify(await inTurn(sessionId, () => runLoopRequest(api, invocation.agent, request))) }
      } catch (error: unknown) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  }), `${LOOP_COMMAND} command`)
}

async function runLoopRequest(api: LoopScheduleApi, agent: Agent, request: LoopCommandRequest): Promise<unknown> {
  const sessionId = agent.session.id
  switch (request.op) {
    case 'create': {
      const target = request.request.target
      if (target?.kind !== 'session' || target.sessionId !== sessionId) throw new Error('a loop task must deliver to this session')
      return await api.create(request.request)
    }
    case 'delete': {
      const own = new Set(sessionSchedules(await api.catalog(), sessionId).map(entry => entry.id))
      for (const id of request.ids) if (own.has(brandString<ScheduleId>(id))) await api.remove(brandString<ScheduleId>(id))
      return { inFlight: await pendingSelfPacedRun(agent) !== undefined } satisfies LoopDeleteResult
    }
    case 'pause':
      await pauseSessionLoops(api, sessionId, new Set(request.owned), await pendingSelfPacedRun(agent))
      return null
    case 'resume':
      return await resumeSessionLoops(api, sessionId, new Set(request.owned), await pendingSelfPacedRun(agent))
    default: {
      const unreachable: never = request
      throw new Error(`unknown tui-loop request ${JSON.stringify(unreachable)}`)
    }
  }
}

function registerWakeup(ctx: Context, inTurn: SessionQueue): void {
  ctx.tools.register(defineTool({
    name: LOOP_WAKEUP_TOOL,
    host: 'independent',
    description: DESCRIPTION,
    parameters: {
      prompt: { type: 'string', required: true, description: 'The loop prompt, exactly as this run received it, without the /loop note.' },
      delay_seconds: { type: 'integer', description: `Seconds until the next run, ${String(MIN_WAKEUP_SECONDS)} to ${String(MAX_WAKEUP_SECONDS)}. Required unless stop is true.` },
      reason: { type: 'string', required: true, description: 'One short sentence on why this delay, or why the loop ends.' },
      stop: { type: 'boolean', description: 'true ends the loop: nothing more is booked. Only when the end the prompt names has come, or the user asks to stop.' },
    },
    output: { schema: { type: 'json' }, render: renderValue },
    async execute(args, exec): Promise<WakeupResult> {
      const agent = exec.agent
      if (agent === undefined) return internalError()
      if (delegationDepthOf(agent) > 0) {
        return { code: 'subagent_session', message: 'A delegated subagent cannot book loop runs.' }
      }
      const asked = args.prompt.trim()
      if (args.stop !== true && asked === '') {
        return { code: 'invalid_prompt', message: 'prompt must repeat the loop prompt.' }
      }
      const sessionId = agent.session.id
      const book = async (): Promise<WakeupResult> => {
        // The run text in the Session log holds the loop's prompt and end; the model may reword its argument.
        const { run: active, stopped } = await currentLoopTurn(agent)
        const stop = args.stop === true || stopped
        const prompt = active?.prompt ?? asked
        const catalog = await ctx.schedule.catalog()
        if (!stop && hasFixedLoop(catalog, sessionId, prompt)) {
          return { code: 'fixed_loop', message: 'This prompt already repeats on a fixed interval; nothing needs booking.' }
        }
        // Every earlier link of the Session's self-paced loop, delivered or pending, gives way to the
        // new one, which keeps the loop's end time and stays paused while the TUI has left the Session.
        const links = loopTasks(catalog, sessionId).filter(isSelfPacedTask)
        const ends = links.map(loopEndsAt).filter(time => time !== undefined)
        const endsAt = active?.endsAt ?? (ends.length === 0 ? Date.now() + LOOP_LIFETIME_MS : Math.max(...ends))
        const delaySeconds = clampDelay(args.delay_seconds)
        const ended = !stop && !fitsBeforeEnd(endsAt, delaySeconds)
        // Booked before the old links go, so a failed booking leaves the loop as it was.
        const task = stop || ended
          ? undefined
          : await ctx.schedule.create(selfPacedRunRequest({ prompt, endsAt }, sessionId, delaySeconds), sessionId, exec.signal)
        if (task !== undefined && links.some(entry => entry.status === 'paused')) {
          await ctx.schedule.edit({ id: task.id, action: 'update', patch: { active: false } }, sessionId, exec.signal)
        }
        for (const entry of links) await ctx.schedule.edit({ id: entry.id, action: 'delete' }, sessionId, exec.signal)
        if (task !== undefined) return { scheduled: true, delaySeconds, runAt: task.scheduledAt }
        if (stop) return { stopped: true }
        return { code: 'loop_ended', message: 'The next run would come after this loop\'s 7-day end; nothing more is booked.' }
      }
      try {
        return await inTurn(sessionId, book)
      } catch (error: unknown) {
        if (error instanceof ScheduleInputError) return { code: 'internal_error', message: error.message }
        return internalError()
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.stop === true ? 'End loop' : 'Book next loop run',
      kind: 'other',
      rawInput: args,
    }),
  }))
}

/**
 * The delay a call books: the requested one within the allowed range, the shortest when absent.
 * @param requested - `delay_seconds` as the model passed it.
 * @returns whole seconds.
 */
export function clampDelay(requested: number | undefined): number {
  if (requested === undefined) return MIN_WAKEUP_SECONDS
  return Math.min(MAX_WAKEUP_SECONDS, Math.max(MIN_WAKEUP_SECONDS, Math.round(requested)))
}

function hasFixedLoop(catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId, prompt: string): boolean {
  // Any task of the Session repeating this prompt counts, including one the model created.
  return sessionSchedules(catalog, sessionId)
    .some(entry => !isSelfPacedTask(entry) && isRepeatingTask(entry) && entry.prompt.trim() === prompt)
}

function renderValue(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function internalError(): WakeupResult {
  return { code: 'internal_error', message: 'The loop run could not be booked.' }
}

/**
 * Host plugin behind the TUI's self-paced `/loop`: the `loop_wakeup` tool, with which the model
 * books the next run of the loop or ends it.
 *
 * Each call replaces the calling Session's pending self-paced run with a one-shot Host Schedule
 * task that delivers the run text back to that Session after `delay_seconds`, or with nothing when
 * `stop` is set, so a Session never holds two pending wakeups. The new run keeps the loop's end
 * time, and stays paused when the replaced one was paused because the TUI left the Session; past
 * the end time nothing is booked. The TUI writes this plugin into the
 * Web profile patch at the Host root; a root tool registration is inherited by every preset.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { ScheduleInputError } from '@deepseek-ai/dsh-schedule'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule'
import type { ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  LOOP_COMMAND,
  LOOP_LIFETIME_MS,
  LOOP_WAKEUP_TOOL,
  MAX_WAKEUP_SECONDS,
  MIN_WAKEUP_SECONDS,
  SELF_PACED_TITLE_PREFIX,
  clearSelfPacedLinks,
  loopEndsAt,
  loopTasks,
  parseLoopCommandRequest,
  pauseSessionLoops,
  resumeSessionLoops,
  loopTitle,
  promptOfRunText,
  selfPacedRunText,
  sessionSchedules,
} from '../loop.ts'
import type { LoopCommandRequest, LoopScheduleApi } from '../loop.ts'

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
  ctx.inject(['schedule'], registerWakeup)
  ctx.inject(['schedule', 'commands'], registerLoopCommand)
}

/**
 * Register {@link LOOP_COMMAND}: the TUI's loop task writes, made as the receiving Session so
 * Schedule sends that Session no change notice for them. Each request touches only tasks that
 * deliver to that Session; the result text is JSON.
 */
function registerLoopCommand(ctx: Context): void {
  ctx.effect(() => ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-tui-loop'),
    name: LOOP_COMMAND,
    description: 'Pause, resume, create, and delete /loop tasks of this session (used by dsh tui)',
    recordInput: false,
    handler: async (invocation): Promise<CommandResult> => {
      const request = parseLoopCommandRequest(invocation.rawInput.trim())
      if (request === undefined) return { kind: 'error', text: 'invalid tui-loop request' }
      const sessionId = invocation.agent.session.id
      const signal = invocation.signal
      const api: LoopScheduleApi = {
        catalog: () => ctx.schedule.catalog(),
        create: request => ctx.schedule.create(request, sessionId, signal),
        setActive: async (id, active) => { await ctx.schedule.edit({ id, action: 'update', patch: { active } }, sessionId, signal) },
        remove: async (id) => { await ctx.schedule.edit({ id, action: 'delete' }, sessionId, signal) },
      }
      try {
        return { kind: 'success', text: JSON.stringify(await runLoopRequest(api, sessionId, request)) }
      } catch (error: unknown) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  }), `${LOOP_COMMAND} command`)
}

async function runLoopRequest(api: LoopScheduleApi, sessionId: SessionId, request: LoopCommandRequest): Promise<unknown> {
  switch (request.op) {
    case 'create': {
      const target = request.request.target
      if (target?.kind !== 'session' || target.sessionId !== sessionId) throw new Error('a loop task must deliver to this session')
      return await api.create(request.request)
    }
    case 'delete': {
      const own = new Set(sessionSchedules(await api.catalog(), sessionId).map(entry => entry.id))
      for (const id of request.ids) if (own.has(brandString<ScheduleId>(id))) await api.remove(brandString<ScheduleId>(id))
      return null
    }
    case 'clear-self-paced':
      await clearSelfPacedLinks(api, sessionId)
      return null
    case 'pause':
      await pauseSessionLoops(api, sessionId, { owned: new Set(request.owned), running: request.running, started: request.started })
      return null
    case 'resume':
      return await resumeSessionLoops(api, sessionId, new Set(request.owned))
    default: {
      const unreachable: never = request
      throw new Error(`unknown tui-loop request ${JSON.stringify(unreachable)}`)
    }
  }
}

function registerWakeup(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: LOOP_WAKEUP_TOOL,
    environment: 'independent',
    description: DESCRIPTION,
    parameters: {
      prompt: { type: 'string', required: true, description: 'The loop prompt, exactly as this run received it, without the /loop note.' },
      delay_seconds: { type: 'integer', description: `Seconds until the next run, ${String(MIN_WAKEUP_SECONDS)} to ${String(MAX_WAKEUP_SECONDS)}. Required unless stop is true.` },
      reason: { type: 'string', required: true, description: 'One short sentence on why this delay, or why the loop ends.' },
      stop: { type: 'boolean', description: 'true ends the loop: nothing more is booked.' },
    },
    output: { schema: { type: 'json' }, render: renderValue },
    async execute(args, exec): Promise<WakeupResult> {
      const agent = exec.agent
      if (agent === undefined) return internalError()
      if (delegationDepthOf(agent) > 0) {
        return { code: 'subagent_session', message: 'A delegated subagent cannot book loop runs.' }
      }
      const prompt = args.prompt.trim()
      if (args.stop !== true && prompt === '') {
        return { code: 'invalid_prompt', message: 'prompt must repeat the loop prompt.' }
      }
      try {
        const sessionId = agent.session.id
        const catalog = await ctx.schedule.catalog()
        if (args.stop !== true && hasFixedLoop(catalog, sessionId, prompt)) {
          return { code: 'fixed_loop', message: 'This prompt already repeats on a fixed interval; nothing needs booking.' }
        }
        // Every earlier link of the Session's self-paced loop, delivered or pending, gives way to the
        // new one, which keeps the loop's end time and stays paused while the TUI has left the Session.
        const links = loopTasks(catalog, sessionId).filter(entry => entry.title.startsWith(SELF_PACED_TITLE_PREFIX))
        const own = links.filter(entry => promptOfRunText(entry.prompt).trim() === prompt)
        const ends = own.map(loopEndsAt).filter(time => time !== undefined)
        const endsAt = ends.length === 0 ? Date.now() + LOOP_LIFETIME_MS : Math.max(...ends)
        const paused = own.some(entry => entry.status === 'paused')
        for (const entry of links) await ctx.schedule.edit({ id: entry.id, action: 'delete' }, sessionId, exec.signal)
        if (args.stop === true) return { stopped: true }
        if (Date.now() >= endsAt) return { code: 'loop_ended', message: 'This loop reached its 7-day end; nothing more is booked.' }
        const delaySeconds = clampDelay(args.delay_seconds)
        const task = await ctx.schedule.create({
          title: loopTitle('self-paced', prompt),
          prompt: selfPacedRunText(prompt, endsAt),
          timing: { kind: 'after', after_seconds: delaySeconds },
          target: { kind: 'session', sessionId },
        }, sessionId, exec.signal)
        if (paused) await ctx.schedule.edit({ id: task.id, action: 'update', patch: { active: false } }, sessionId, exec.signal)
        return { scheduled: true, delaySeconds, runAt: task.scheduledAt }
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
  // Any task of the Session repeating this prompt counts, including a fixed loop the model retitled.
  return sessionSchedules(catalog, sessionId)
    .some(entry => !entry.title.startsWith(SELF_PACED_TITLE_PREFIX) && entry.prompt.trim() === prompt)
}

function renderValue(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function internalError(): WakeupResult {
  return { code: 'internal_error', message: 'The loop run could not be booked.' }
}

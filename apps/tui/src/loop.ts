/**
 * `/loop`: run one prompt again and again in the current Session, on a fixed interval or at a
 * pace the model picks, over the Host Schedule service.
 *
 * A fixed loop is one recurring Host task that ends 7 days after it starts. A self-paced loop
 * is a chain of one-shot Host tasks: each run ends with the model calling `loop_wakeup`, which
 * books the next run. Both deliver to the Session that started them and carry the title prefix
 * {@link LOOP_TITLE_PREFIX}, which the TUI and the `loop_wakeup` plugin share. Both end
 * {@link LOOP_LIFETIME_MS} after they start: a fixed loop through its rrule `UNTIL`, a self-paced
 * loop through the end time its run text carries.
 *
 * A loop follows its Session, not a terminal: the TUI pauses a Session's loops when it leaves the
 * Session and resumes them when it opens the Session again, deleting the ones past their end.
 *
 * The `/loop` listing is wider than that prefix: it shows every active task delivering to the
 * Session, since the model can retitle a loop with `schedule_edit` or start its own recurring
 * task with `schedule_create`. Each row's pace is read from the task's timing, not its title.
 */

import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ScheduleCatalogEntry, ScheduleCreateRequest } from '@deepseek-ai/dsh-schedule/client'

/** Title prefix of every Host task that belongs to a `/loop`. */
export const LOOP_TITLE_PREFIX = '/loop · '
/** Title prefix of the pending run of a self-paced loop. */
export const SELF_PACED_TITLE_PREFIX = `${LOOP_TITLE_PREFIX}self-paced · `
/** The model tool that books the next run of a self-paced loop. */
export const LOOP_WAKEUP_TOOL = 'loop_wakeup'
/** Shortest wait between two self-paced runs, in seconds; also the Host's per-task delivery floor. */
export const MIN_WAKEUP_SECONDS = 60
/** Longest wait between two self-paced runs, in seconds. */
export const MAX_WAKEUP_SECONDS = 3600
/** How long a loop keeps running after it starts, in milliseconds, paused time included. */
export const LOOP_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

/** Schedule task titles are bounded by the Host. */
const MAX_TITLE_CHARS = 120
const SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 }
const LEADING_INTERVAL = /^(\d+)([smhd])$/u
const TRAILING_INTERVAL = /\s+every\s+(\d+\s*)?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\s*$/iu

/** What one `/loop` line asks for. */
export type LoopCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'stop'; readonly which: 'all' | number }
  /** `intervalSeconds` is undefined for a self-paced loop. */
  | { readonly kind: 'start'; readonly prompt: string; readonly intervalSeconds?: number }
  | { readonly kind: 'invalid'; readonly message: string }

/**
 * Read the text after `/loop`.
 *
 * The interval is a leading token such as `5m` (units `s`, `m`, `h`, `d`) or a trailing clause
 * such as `every 2 hours`; without one the loop is self-paced. `stop` alone, with `all`, or with
 * a list number stops loops instead.
 * @param args - text after `/loop`, untrimmed.
 * @returns the parsed request.
 */
export function parseLoopCommand(args: string): LoopCommand {
  const text = args.trim()
  if (text === '') return { kind: 'list' }
  const stop = /^stop(?:\s+(all|\d+))?$/iu.exec(text)
  if (stop !== null) {
    const which = stop[1]
    return { kind: 'stop', which: which === undefined || which.toLowerCase() === 'all' ? 'all' : Number(which) }
  }
  const [first = '', ...rest] = text.split(/\s+/u)
  const leading = LEADING_INTERVAL.exec(first)
  if (leading !== null) {
    return start(rest.join(' '), Number(leading[1]) * (SECONDS[leading[2] ?? 's'] ?? 1))
  }
  const trailing = TRAILING_INTERVAL.exec(text)
  if (trailing !== null) {
    const count = trailing[1] === undefined ? 1 : Number(trailing[1].trim())
    // Every unit spelling starts with its one-letter form.
    const unit = (trailing[2] ?? 's').toLowerCase().charAt(0)
    return start(text.slice(0, trailing.index), count * (SECONDS[unit] ?? 1))
  }
  return start(text, undefined)
}

function start(prompt: string, intervalSeconds: number | undefined): LoopCommand {
  const text = prompt.trim()
  if (text === '') return { kind: 'invalid', message: 'Usage: /loop [interval] <prompt>, for example /loop 5m check the build' }
  if (text.startsWith('/')) {
    return { kind: 'invalid', message: 'A loop repeats a prompt; it cannot repeat a slash command in the TUI' }
  }
  if (intervalSeconds === undefined) return { kind: 'start', prompt: text }
  if (intervalSeconds <= 0) return { kind: 'invalid', message: 'The loop interval must be longer than zero' }
  return { kind: 'start', prompt: text, intervalSeconds }
}

/**
 * The interval a fixed loop actually uses: whole minutes, at least one, since the Host delivers
 * one task at most once a minute.
 * @param seconds - the requested interval.
 * @returns the interval in minutes.
 */
export function loopIntervalMinutes(seconds: number): number {
  return Math.max(1, Math.ceil(seconds / 60))
}

/**
 * A short label for an interval in minutes, such as `5m`, `2h`, or `1d`.
 * @param minutes - the interval.
 * @returns the label.
 */
export function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) return `${String(minutes / 1440)}d`
  if (minutes % 60 === 0) return `${String(minutes / 60)}h`
  return `${String(minutes)}m`
}

/**
 * The Host task title of a loop: the prefix, the pace, and the start of the prompt.
 * @param pace - `every 5m` or `self-paced`.
 * @param prompt - the repeated prompt.
 * @returns a title within the Host's length bound.
 */
export function loopTitle(pace: string, prompt: string): string {
  const head = `${LOOP_TITLE_PREFIX}${pace} · `
  const summary = prompt.replace(/\s+/gu, ' ').trim()
  const room = MAX_TITLE_CHARS - Array.from(head).length
  const chars = Array.from(summary)
  return head + (chars.length <= room ? summary : `${chars.slice(0, room - 1).join('')}…`)
}

/**
 * The request that creates a fixed loop: a recurring task delivering `prompt` to `sessionId`
 * every interval after now, until 7 days from now.
 * @param prompt - the repeated prompt.
 * @param intervalSeconds - the requested interval.
 * @param sessionId - the Session that receives each run.
 * @param now - the start time in epoch milliseconds.
 * @returns the Schedule create request.
 */
export function fixedLoopRequest(prompt: string, intervalSeconds: number, sessionId: SessionId, now: number): ScheduleCreateRequest {
  const minutes = loopIntervalMinutes(intervalSeconds)
  const rrule = [
    `DTSTART:${rruleInstant(now)}`,
    `RRULE:FREQ=MINUTELY;INTERVAL=${String(minutes)};UNTIL=${rruleInstant(now + LOOP_LIFETIME_MS)}`,
  ].join('\n')
  return {
    title: loopTitle(`every ${intervalLabel(minutes)}`, prompt),
    prompt,
    timing: { kind: 'rrule', rrule },
    target: { kind: 'session', sessionId },
  }
}

/**
 * The text of one self-paced run: the prompt, then how to keep the loop going or end it, and
 * when the loop ends. The TUI sends it for the first run and `loop_wakeup` books it for every
 * later one, carrying the end time forward.
 * @param prompt - the repeated prompt.
 * @param endsAt - when the loop ends, in epoch milliseconds.
 * @returns model-visible text.
 */
export function selfPacedRunText(prompt: string, endsAt: number): string {
  return [
    prompt,
    '',
    `(This prompt runs in a /loop with no fixed interval. When this run is done, call ${LOOP_WAKEUP_TOOL} with this prompt`,
    `unchanged and a delay_seconds from ${String(MIN_WAKEUP_SECONDS)} to ${String(MAX_WAKEUP_SECONDS)} that fits what you are waiting for,`,
    'or call it with stop: true when the work is complete or no longer needs repeating.',
    `${ENDS_AT_LABEL}${new Date(endsAt).toISOString()}.)`,
  ].join('\n')
}

const ENDS_AT_LABEL = 'The loop ends at '

/**
 * When a loop task ends: the `UNTIL` of a fixed loop's rrule, or the end time a self-paced run
 * text carries.
 * @param entry - a Host task.
 * @returns epoch milliseconds, or undefined when the task states no end.
 */
export function loopEndsAt(entry: ScheduleCatalogEntry): number | undefined {
  if (entry.kind === 'rrule') {
    const until = /;UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/u.exec(entry.rrule)
    if (until === null) return undefined
    const [year, month, day, hour, minute, second] = until.slice(1).map(Number)
    return Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second)
  }
  const index = entry.prompt.lastIndexOf(ENDS_AT_LABEL)
  if (index < 0) return undefined
  const time = Date.parse(entry.prompt.slice(index + ENDS_AT_LABEL.length).replace(/\.\)$/u, ''))
  return Number.isNaN(time) ? undefined : time
}

/**
 * Every task of one Session, in any status, that belongs to a loop: titled as one, or listed in
 * `owned` because this terminal created it.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @param owned - ids of loop tasks this terminal created.
 * @returns the loop tasks.
 */
export function loopTasks(
  catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId, owned: ReadonlySet<string> = new Set(),
): ScheduleCatalogEntry[] {
  return catalog.filter(entry => entry.target.kind === 'session'
    && entry.target.sessionId === sessionId
    && (isLoopTask(entry) || owned.has(entry.id)))
}

/**
 * The repeated prompt inside a self-paced run's text, for display.
 * @param text - a run text, or any other prompt.
 * @returns the prompt alone; other text unchanged.
 */
export function promptOfRunText(text: string): string {
  const marker = text.indexOf('\n\n(This prompt runs in a /loop with no fixed interval.')
  return marker < 0 ? text : text.slice(0, marker)
}

/**
 * Every active or paused task that delivers to one Session, oldest first: what `/loop` lists and
 * stops. The order stays the same as tasks run, so a `/loop stop <n>` number keeps naming the
 * same task; a new task is listed last.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @returns its tasks, loops and others alike.
 */
export function sessionSchedules(catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId): ScheduleCatalogEntry[] {
  return catalog
    .filter(entry => entry.status !== 'ended'
      && entry.target.kind === 'session'
      && entry.target.sessionId === sessionId)
    .sort((left, right) => startedAt(left) - startedAt(right) || left.id.localeCompare(right.id))
}

/**
 * When a task's loop or schedule started. A self-paced loop books a new task for every run, so its
 * start is read from the end time its runs carry forward; any other task started when it was created.
 */
function startedAt(entry: ScheduleCatalogEntry): number {
  const endsAt = isSelfPacedTask(entry) ? loopEndsAt(entry) : undefined
  if (endsAt !== undefined) return endsAt - LOOP_LIFETIME_MS
  return Date.parse(entry.createdAt ?? entry.scheduledAt)
}

/**
 * The active or paused tasks of one Session that still carry the `/loop` title prefix, oldest first.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @returns its loop-titled tasks.
 */
export function sessionLoops(catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId): ScheduleCatalogEntry[] {
  return sessionSchedules(catalog, sessionId).filter(isLoopTask)
}

/**
 * Whether a task carries the `/loop` title prefix.
 * @param entry - a Host task.
 * @returns true for a task a `/loop` created and nothing has retitled.
 */
export function isLoopTask(entry: { readonly title: string }): boolean {
  return entry.title.startsWith(LOOP_TITLE_PREFIX)
}

/**
 * How often a task runs, read from its timing: `self-paced`, `once`, `every 15m`, `daily 09:00`,
 * and so on. An rrule other than a plain secondly to daily interval reads as `rrule`.
 * @param entry - a Host task.
 * @returns the pace label.
 */
export function schedulePace(entry: ScheduleCatalogEntry): string {
  if (entry.title.startsWith(SELF_PACED_TITLE_PREFIX)) return 'self-paced'
  switch (entry.kind) {
    case 'after':
    case 'at':
      return 'once'
    case 'every':
      return `every ${durationLabel(entry.everySeconds)}`
    case 'daily':
      return `daily ${entry.time}`
    case 'weekly':
      return `weekly ${entry.time}`
    case 'cron':
      return `cron ${entry.expression}`
    case 'rrule': {
      const rule = /(?:^|\n)RRULE:(.*)$/mu.exec(entry.rrule)?.[1] ?? ''
      const frequency = /(?:^|;)FREQ=([A-Z]+)/u.exec(rule)?.[1]
      const interval = Number(/(?:^|;)INTERVAL=(\d+)/u.exec(rule)?.[1] ?? '1')
      const unit = frequency === undefined ? undefined : RRULE_UNIT_SECONDS[frequency]
      return unit === undefined ? 'rrule' : `every ${durationLabel(unit * interval)}`
    }
  }
}

const RRULE_UNIT_SECONDS: Readonly<Record<string, number>> = { SECONDLY: 1, MINUTELY: 60, HOURLY: 3600, DAILY: 86_400 }

function durationLabel(seconds: number): string {
  if (seconds % 86_400 === 0) return `${String(seconds / 86_400)}d`
  if (seconds % 3600 === 0) return `${String(seconds / 3600)}h`
  if (seconds % 60 === 0) return `${String(seconds / 60)}m`
  return `${String(seconds)}s`
}

/**
 * One line per task for `/loop`, numbered for `/loop stop <n>`. A `/loop` task shows `loop` and
 * its prompt summary; any other task shows `schedule` and its own title.
 * @param entries - the Session's tasks, in list order.
 * @param now - the current time in epoch milliseconds.
 * @returns the listing.
 */
export function describeLoops(entries: readonly ScheduleCatalogEntry[], now: number): string {
  if (entries.length === 0) return 'No loops or scheduled tasks in this session. Start a loop with /loop [interval] <prompt>'
  return [
    ...entries.map((entry, index) => {
      const loop = isLoopTask(entry)
      // A loop title repeats the pace it started with; the pace shown is read from the timing.
      const name = loop ? entry.title.replace(/^\/loop · [^·]+ · /u, '') : entry.title
      const next = entry.status === 'paused' ? 'paused' : `next run ${untilLabel(Date.parse(entry.scheduledAt) - now)}`
      return `${String(index + 1)}. [${loop ? 'loop' : 'schedule'}] ${schedulePace(entry)} · ${name}  (${next})`
    }),
    '',
    'Stop one with /loop stop <n>, or all with /loop stop',
  ].join('\n')
}

function untilLabel(ms: number): string {
  if (ms <= 0) return 'now'
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `in ${String(minutes)}m`
  const hours = Math.floor(minutes / 60)
  return `in ${String(hours)}h${minutes % 60 === 0 ? '' : `${String(minutes % 60)}m`}`
}

/**
 * The prompt a scheduled message carries, for the transcript. Schedule frames a delivery as
 * `[SCHEDULE REMINDER]` with a `reminder_prompt_json:` line, or as a batch with `reminders_json:`.
 * @param text - the delivered message text.
 * @returns the prompts it carries, or undefined when the text is not a schedule framing.
 */
export function scheduledPrompts(text: string): string[] | undefined {
  const lines = text.split('\n')
  if (lines[0] === '[SCHEDULE REMINDER]') {
    const prompt = framedJson(lines, 'reminder_prompt_json: ')
    return typeof prompt === 'string' ? [promptOfRunText(prompt)] : undefined
  }
  if (lines[0] === '[SCHEDULE REMINDER BATCH]') {
    const items = framedJson(lines, 'reminders_json: ')
    if (!Array.isArray(items)) return undefined
    return items.flatMap((item: unknown) => {
      if (typeof item !== 'object' || item === null || !('reminder_prompt' in item)) return []
      const prompt = item.reminder_prompt
      return typeof prompt === 'string' ? [promptOfRunText(prompt)] : []
    })
  }
  return undefined
}

function framedJson(lines: readonly string[], label: string): unknown {
  const line = lines.find(item => item.startsWith(label))
  if (line === undefined) return undefined
  try {
    return JSON.parse(line.slice(label.length))
  } catch (error) {
    // Malformed framing JSON reads as no prompt; the transcript then shows nothing for it.
    void error
    return undefined
  }
}

/**
 * An RFC 5545 UTC date-time, whole seconds: `20261207T030405Z`.
 * @param ms - epoch milliseconds.
 * @returns the instant.
 */
function rruleInstant(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')
}

/** The Host command, registered by the `loop_wakeup` plugin, through which the TUI edits a Session's loop tasks. */
export const LOOP_COMMAND = 'tui-loop'

/**
 * Schedule writes the loop lifecycle needs. The Host command implements them as the receiving
 * Session, so Schedule sends that Session no change notice; the TUI's fallback uses the Remote.
 */
export interface LoopScheduleApi {
  /** @returns every Host task. */
  catalog(): Promise<readonly ScheduleCatalogEntry[]>
  /**
   * @param request - the task to create.
   * @returns the stored task.
   */
  create(request: ScheduleCreateRequest): Promise<ScheduleCatalogEntry>
  /**
   * @param id - the task.
   * @param active - false pauses, true resumes.
   */
  setActive(id: ScheduleCatalogEntry['id'], active: boolean): Promise<void>
  /** @param id - the task to delete. */
  remove(id: ScheduleCatalogEntry['id']): Promise<void>
}

/**
 * {@link LoopScheduleApi} over the Remote Schedule methods. Schedule then sends the Session a
 * change notice for each write.
 * @param remote - Remote Schedule methods.
 * @param remote.scheduleCatalog - lists every task.
 * @param remote.createSchedule - creates a task.
 * @param remote.setScheduleActive - pauses or resumes a task.
 * @param remote.deleteSchedule - deletes a task.
 * @returns the writes.
 */
export function remoteLoopApi(remote: {
  scheduleCatalog(): Promise<readonly ScheduleCatalogEntry[]>
  createSchedule(request: ScheduleCreateRequest): Promise<ScheduleCatalogEntry>
  setScheduleActive(id: ScheduleCatalogEntry['id'], active: boolean): Promise<void>
  deleteSchedule(id: ScheduleCatalogEntry['id']): Promise<void>
}): LoopScheduleApi {
  return {
    catalog: () => remote.scheduleCatalog(),
    create: request => remote.createSchedule(request),
    setActive: (id, active) => remote.setScheduleActive(id, active),
    remove: id => remote.deleteSchedule(id),
  }
}

/** A self-paced loop the TUI started whose first link `loop_wakeup` has not booked yet. */
export interface StartedSelfPacedLoop {
  readonly prompt: string
  readonly endsAt: number
}

/** One request of the {@link LOOP_COMMAND} Host command, always about the receiving Session. */
export type LoopCommandRequest =
  | { readonly op: 'create'; readonly request: ScheduleCreateRequest }
  | { readonly op: 'delete'; readonly ids: readonly string[] }
  | { readonly op: 'clear-self-paced' }
  | { readonly op: 'pause'; readonly owned: readonly string[]; readonly running: boolean; readonly started?: StartedSelfPacedLoop }
  | { readonly op: 'resume'; readonly owned: readonly string[] }

/**
 * Delete every self-paced link of a Session in any status, so a new self-paced loop starts its
 * own end time.
 * @param api - Schedule writes.
 * @param sessionId - the Session.
 */
export async function clearSelfPacedLinks(api: LoopScheduleApi, sessionId: SessionId): Promise<void> {
  for (const entry of loopTasks(await api.catalog(), sessionId).filter(isSelfPacedTask)) await api.remove(entry.id)
}

/**
 * Pause the loops of a Session the TUI is leaving. When a self-paced run is still in flight and
 * has booked nothing yet, a paused run is booked in its place; `loop_wakeup` then keeps the run
 * it books paused too.
 * @param api - Schedule writes.
 * @param sessionId - the Session being left.
 * @param options - loop tasks this terminal created, whether a turn of the Session runs, and the
 * self-paced loop this terminal started there, if any.
 * @param options.owned - ids of loop tasks this terminal created.
 * @param options.running - whether a turn of the Session is running.
 * @param options.started - the self-paced loop this terminal started in the Session.
 */
export async function pauseSessionLoops(api: LoopScheduleApi, sessionId: SessionId, options: {
  readonly owned: ReadonlySet<string>
  readonly running: boolean
  readonly started?: StartedSelfPacedLoop | undefined
}): Promise<void> {
  const tasks = loopTasks(await api.catalog(), sessionId, options.owned)
  for (const entry of tasks.filter(item => item.status === 'active')) await api.setActive(entry.id, false)
  const selfPaced = tasks.filter(isSelfPacedTask)
  if (!options.running || selfPaced.some(item => item.status !== 'ended')) return
  // Once loop_wakeup has booked a link, the link and not the start record describes the loop.
  const started = selfPaced.length === 0 ? options.started : undefined
  const [latest] = selfPaced.sort((left, right) => Date.parse(right.scheduledAt) - Date.parse(left.scheduledAt))
  const prompt = started?.prompt ?? (latest === undefined ? undefined : promptOfRunText(latest.prompt).trim())
  const endsAt = started?.endsAt ?? (latest === undefined ? undefined : loopEndsAt(latest))
  if (prompt === undefined || endsAt === undefined || endsAt <= Date.now()) return
  const task = await api.create({
    title: loopTitle('self-paced', prompt),
    prompt: selfPacedRunText(prompt, endsAt),
    timing: { kind: 'after', after_seconds: MIN_WAKEUP_SECONDS },
    target: { kind: 'session', sessionId },
  })
  await api.setActive(task.id, false)
}

/**
 * Resume the loops a Session had paused and delete the ones that ended or are past their 7-day end.
 * @param api - Schedule writes.
 * @param sessionId - the Session being opened.
 * @param owned - ids of loop tasks this terminal created.
 * @returns how many loops run in the Session now.
 */
export async function resumeSessionLoops(api: LoopScheduleApi, sessionId: SessionId, owned: ReadonlySet<string>): Promise<number> {
  const now = Date.now()
  let count = 0
  for (const entry of loopTasks(await api.catalog(), sessionId, owned)) {
    const endsAt = loopEndsAt(entry)
    if (entry.status === 'ended' || (endsAt !== undefined && endsAt <= now)) {
      await api.remove(entry.id)
      continue
    }
    if (entry.status === 'paused') await api.setActive(entry.id, true)
    count++
  }
  return count
}

/**
 * Read one {@link LOOP_COMMAND} request from its JSON input.
 * @param text - the command input.
 * @returns the request, or undefined when the input is not one.
 */
export function parseLoopCommandRequest(text: string): LoopCommandRequest | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // Input that is not JSON is not a request; the command reports it as invalid.
    void error
    return undefined
  }
  if (typeof value !== 'object' || value === null || !('op' in value)) return undefined
  const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every(item => typeof item === 'string')
  switch (value.op) {
    case 'create':
      return 'request' in value && typeof value.request === 'object' && value.request !== null
        ? { op: 'create', request: value.request as ScheduleCreateRequest }
        : undefined
    case 'delete':
      return 'ids' in value && strings(value.ids) ? { op: 'delete', ids: value.ids } : undefined
    case 'clear-self-paced':
      return { op: 'clear-self-paced' }
    case 'resume':
      return 'owned' in value && strings(value.owned) ? { op: 'resume', owned: value.owned } : undefined
    case 'pause': {
      if (!('owned' in value) || !strings(value.owned) || !('running' in value) || typeof value.running !== 'boolean') return undefined
      const started = 'started' in value ? value.started : undefined
      if (started === undefined) return { op: 'pause', owned: value.owned, running: value.running }
      if (typeof started !== 'object' || started === null || !('prompt' in started) || !('endsAt' in started)
        || typeof started.prompt !== 'string' || typeof started.endsAt !== 'number') return undefined
      return { op: 'pause', owned: value.owned, running: value.running, started: { prompt: started.prompt, endsAt: started.endsAt } }
    }
    default:
      return undefined
  }
}

/**
 * Whether a task is a link of a self-paced loop.
 * @param entry - a Host task.
 * @returns true for a task titled as a self-paced loop run.
 */
export function isSelfPacedTask(entry: { readonly title: string }): boolean {
  return entry.title.startsWith(SELF_PACED_TITLE_PREFIX)
}

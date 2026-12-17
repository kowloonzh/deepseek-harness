/**
 * What the TUI and its swarm Host plugin share: the Host command behind `/swarm`, its requests,
 * and the board it answers with.
 *
 * Swarm mode belongs to one Session. While it is on, the plugin (`host/swarm.ts`) tells the
 * Session's root agent to coordinate subagents instead of doing the work. It stays on, across
 * resume and Host restarts, until `/swarm off`.
 */

import { formatDuration } from './status-panel.ts'

/** The Host command behind `/swarm`; the TUI hides it from menus and the transcript. */
export const SWARM_COMMAND = 'tui-swarm'

/** Key of the Session projection holding whether swarm mode is on. */
export const SWARM_PROJECTION = 'tuiSwarm'

/**
 * Argument of {@link SWARM_COMMAND}: switch the mode, read the board, or `recover`, which tells
 * the coordinator about subagents a Host stop cut off. The TUI sends `recover` by itself.
 */
export type SwarmCommandRequest = 'on' | 'off' | 'board' | 'recover'

/** One subagent of the Session. */
export interface SwarmMember {
  readonly name: string
  /** `running` while a turn executes, `idle` otherwise; `unreadable` when its record cannot be read. */
  readonly status: 'running' | 'idle' | 'unreadable'
  readonly description?: string | undefined
  /** Working time: of the running turn, or of all turns while idle. Undefined when unknown. */
  readonly workedMs?: number | undefined
  /** Whether the last turn ended normally; undefined while running or when unknown. */
  readonly completed?: boolean | undefined
}

/** One task of the Session's shared task board. */
export interface SwarmTask {
  /** Id on the shared task board, such as `task-3`; a Host with an older plugin leaves it out. */
  readonly id?: string | undefined
  readonly subject: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly owner?: string | undefined
  /** Whether a pending task still waits for another one. */
  readonly blocked: boolean
  /** Ids of the unfinished tasks it waits for. */
  readonly waitsFor?: readonly string[] | undefined
}

/** What {@link SWARM_COMMAND} answers with, as JSON. */
export interface SwarmBoard {
  readonly on: boolean
  /** Subagents running now and the most that can run at once. */
  readonly running: number
  readonly limit: number
  readonly members: readonly SwarmMember[]
  /** Undefined while Agent Teams, which owns the shared task board, is off or missing. */
  readonly tasks?: readonly SwarmTask[] | undefined
}

/** What {@link SWARM_COMMAND} answers `recover` with, as JSON. */
export interface SwarmRecovery {
  /** Names of the subagents the coordinator was told about; empty when there was nothing to tell. */
  readonly interrupted: readonly string[]
}

/** One `/swarm` line: a request for the Host, or a task that also turns the mode on. */
export type SwarmLine =
  | { readonly kind: 'request'; readonly request: SwarmCommandRequest }
  | { readonly kind: 'task'; readonly task: string }

/**
 * Parse the argument text of `/swarm`. Without arguments it turns the mode on.
 * @param text - what follows `/swarm`.
 * @returns the request or the task.
 */
export function parseSwarmArguments(text: string): SwarmLine {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'request', request: 'on' }
  const request = parseSwarmCommandRequest(trimmed)
  return request === undefined || request === 'recover' ? { kind: 'task', task: trimmed } : { kind: 'request', request }
}

/**
 * Read a request the Host command received.
 * @param text - the command's raw input.
 * @returns the request, or undefined when it is not one.
 */
export function parseSwarmCommandRequest(text: string): SwarmCommandRequest | undefined {
  const trimmed = text.trim()
  return trimmed === 'on' || trimmed === 'off' || trimmed === 'board' || trimmed === 'recover' ? trimmed : undefined
}

const TASK_MARKS = { completed: '[x]', in_progress: '[>]', pending: '[ ]' } as const

/** Completed tasks the board lists one by one; older ones are only counted. */
const COMPLETED_SHOWN = 5

/**
 * A task's number as the user and the coordinator name it: `#3` for `task-3`.
 * @param id - the task's id on the shared task board.
 * @returns the number, or the id itself when it has another form.
 */
export function taskNumber(id: string): string {
  return id.replace(/^task-(?=\d+$)/u, '#')
}

/**
 * The board as transcript text. Tasks come first, open ones on top, each with its number and the
 * numbers it waits for; then the subagents, running ones on top, numbered in the order they started.
 * @param board - the Host's answer.
 * @returns the text, one line per task and subagent.
 */
export function describeSwarmBoard(board: SwarmBoard): string {
  const { tasks } = board
  const done = tasks?.filter(task => task.status === 'completed') ?? []
  const heading = [
    `Swarm ${board.on ? 'on' : 'off'}`,
    `${String(board.running)}/${String(board.limit)} subagents running`,
    ...(tasks === undefined || tasks.length === 0 ? [] : [`${String(done.length)}/${String(tasks.length)} tasks completed`]),
  ].join(' · ')
  return [
    heading,
    ...(tasks === undefined ? [] : ['', ...taskLines(tasks, done)]),
    '',
    ...memberLines(board.members, tasks ?? []),
  ].join('\n')
}

function taskLines(tasks: readonly SwarmTask[], done: readonly SwarmTask[]): string[] {
  if (tasks.length === 0) return ['Tasks: none yet']
  const shown = [
    ...tasks.filter(task => task.status === 'in_progress'),
    ...tasks.filter(task => task.status === 'pending' && !task.blocked),
    ...tasks.filter(task => task.status === 'pending' && task.blocked),
    ...done.slice(-COMPLETED_SHOWN),
  ]
  const label = (task: SwarmTask): string => task.id === undefined ? '-' : taskNumber(task.id)
  const width = Math.max(...shown.map(task => label(task).length))
  const hidden = done.length - COMPLETED_SHOWN
  return [
    'Tasks',
    ...shown.map(task => `  ${[
      `${label(task).padStart(width)} ${TASK_MARKS[task.status]} ${task.subject}`,
      ...(task.owner === undefined ? [] : [task.owner]),
      ...(task.status === 'pending' ? [pendingReason(task)] : []),
    ].join(' · ')}`),
    ...(hidden > 0 ? [`  ${String(hidden)} earlier completed ${hidden === 1 ? 'task' : 'tasks'} not shown`] : []),
  ]
}

function pendingReason(task: SwarmTask): string {
  if (!task.blocked) return 'ready to start'
  const waitsFor = task.waitsFor ?? []
  return waitsFor.length === 0 ? 'blocked' : `waits for ${waitsFor.map(taskNumber).join(', ')}`
}

function memberLines(members: readonly SwarmMember[], tasks: readonly SwarmTask[]): string[] {
  if (members.length === 0) return ['Subagents: none yet']
  const numbered = members.map((member, index) => ({ member, number: String(index + 1) }))
  const width = String(members.length).length
  const working = (member: SwarmMember): string[] => tasks.flatMap(task =>
    task.status === 'in_progress' && task.owner === member.name && task.id !== undefined ? [taskNumber(task.id)] : [])
  return [
    'Subagents',
    ...[
      ...numbered.filter(({ member }) => member.status === 'running'),
      ...numbered.filter(({ member }) => member.status !== 'running'),
    ].map(({ member, number }) => `  ${[
      `${number.padStart(width)}. ${member.name}`,
      memberState(member),
      ...(working(member).length === 0 ? [] : [working(member).join(', ')]),
      ...(member.description === undefined ? [] : [member.description]),
    ].join(' · ')}`),
  ]
}

function memberState(member: SwarmMember): string {
  const state = member.status === 'idle' && member.completed !== undefined
    ? (member.completed ? 'finished' : 'stopped before finishing')
    : member.status
  return member.workedMs === undefined ? state : `${state} ${formatDuration(member.workedMs)}`
}

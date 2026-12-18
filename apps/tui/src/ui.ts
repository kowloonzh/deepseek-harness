/** Shared terminal interaction models. */

import type {
  SessionSummary,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
} from '@deepseek-ai/dsh-user-questions/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { QueuePrompt } from './transcript.ts'

/** Approval fields presented by the terminal UI. */
export interface ApprovalUiRequest {
  readonly toolName: string
  readonly callId?: ToolCallId
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}

/** User-question fields presented by the terminal UI. */
export interface QuestionUiRequest {
  readonly questions: AskUserQuestionItem[]
  readonly signal?: AbortSignal
  readonly wait?: {
    readonly callId: ToolCallId
    readonly timed?: boolean
  }
}

/** One reasoning depth a model route accepts. */
export interface ModelEffortChoice {
  /** Effort identifier sent to the host. */
  readonly id: string
  /** Operator-facing label. */
  readonly name: string
  /** Optional explanation of when the effort suits a task. */
  readonly description?: string
}

/** One selectable model and its provider, plus the reasoning depths it accepts. */
export interface ModelChoice {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
  /** Depths this route accepts; empty when the model has no reasoning control. */
  readonly efforts: readonly ModelEffortChoice[]
  /** Depth the host applies when the selection names none. */
  readonly defaultEffort?: string
}

/** Session picker state. */
export interface SessionPicker {
  readonly kind: 'sessions'
  readonly items: readonly SessionSummary[]
  index: number
  /** The `/resume` search term the items matched; absent when the picker lists every Session. */
  readonly query?: string
}

/**
 * A Session's title from its projection hints.
 * @param item - a listed Session.
 * @returns the non-blank title, or undefined when the Session has none yet.
 */
export function sessionTitleText(item: { readonly projections?: { readonly values: unknown } }): string | undefined {
  const values = item.projections?.values
  if (typeof values !== 'object' || values === null || !('title' in values)) return undefined
  const title = values.title
  return typeof title === 'string' && title.trim() !== '' ? title : undefined
}

/** What `/resume <term>` resolved to: one Session to open, or the Sessions that match. */
export type SessionLookup =
  | { readonly kind: 'open'; readonly sessionId: SessionSummary['sessionId'] }
  | { readonly kind: 'matches'; readonly items: readonly SessionSummary[] }

/**
 * Resolve the argument of `/resume`. A Session id, or a prefix of one (with or without its
 * `session-` lead) that names exactly one Session, opens that Session. Otherwise every
 * whitespace-separated word must appear, ignoring case, in the Session's title, directory, or id;
 * Sessions whose title holds every word come before the others. Only when no Session matches
 * that way does a word match a title holding its characters in order, so `dply` finds "Deploy".
 * Each group keeps the Host's order, newest first.
 * @param items - the Host's Sessions, newest first.
 * @param term - the trimmed, non-empty text after `/resume`.
 * @returns the Session to open, or the matches, which may be none.
 */
export function lookupSessions(items: readonly SessionSummary[], term: string): SessionLookup {
  const exact = items.find(item => String(item.sessionId) === term)
  if (exact !== undefined) return { kind: 'open', sessionId: exact.sessionId }
  if (!/\s/u.test(term)) {
    const prefix = term.toLowerCase()
    const named = items.filter((item) => {
      const id = String(item.sessionId).toLowerCase()
      return id.startsWith(prefix) || id.replace(/^session-/u, '').startsWith(prefix)
    })
    if (named.length === 1 && named[0] !== undefined && prefix.length >= 4) return { kind: 'open', sessionId: named[0].sessionId }
  }
  const words = term.toLowerCase().split(/\s+/u).filter(word => word !== '')
  const titles = new Map(items.map(item => [item, (sessionTitleText(item) ?? '').toLowerCase()]))
  const titled = items.filter(item => words.every(word => titles.get(item)?.includes(word) === true))
  const elsewhere = items.filter((item) => {
    if (titled.includes(item)) return false
    const text = [titles.get(item), item.cwd ?? '', String(item.sessionId)].join('\n').toLowerCase()
    return words.every(word => text.includes(word))
  })
  if (titled.length + elsewhere.length > 0) return { kind: 'matches', items: [...titled, ...elsewhere] }
  return { kind: 'matches', items: items.filter(item => words.every(word => inOrder(word, titles.get(item) ?? ''))) }
}

/** Whether every character of `word` appears in `text` in the same order. */
function inOrder(word: string, text: string): boolean {
  let at = 0
  for (const char of Array.from(word)) {
    const found = text.indexOf(char, at)
    if (found < 0) return false
    at = found + char.length
  }
  return true
}

/**
 * Model picker state.
 *
 * The picker runs in two stages so a model and its reasoning depth are chosen
 * together, mirroring how Codex offers the depth per model instead of as a
 * separate setting: `stage` is `'model'` while choosing the route and
 * `'effort'` while choosing its depth.
 */
export interface ModelPicker {
  readonly kind: 'models'
  readonly items: readonly ModelChoice[]
  index: number
  /** Stage currently accepting input. */
  stage: 'model' | 'effort'
  /** Route picked in the model stage, once `stage` is `'effort'`. */
  readonly chosen?: ModelChoice
  /** Depth highlighted in the effort stage. */
  effortIndex: number
}

/** Pending queue manager. */
export interface QueuePicker {
  readonly kind: 'queue'
  readonly items: readonly QueuePrompt[]
  index: number
}

/** A prompt awaiting Host admission. */
export interface PendingSubmission {
  readonly mode: 'queue' | 'steer'
  readonly text: string
  readonly imageCount: number
}

/** One `/` completion candidate from the local TUI, Host commands, or skills. */
export interface SlashSuggestion {
  readonly name: string
  readonly description: string
  readonly source: 'local' | 'command' | 'skill'
  /** Host command declaring `input.attachments`; only such a name may carry composer images. */
  readonly attachments?: boolean
}

/** Approval overlay state and its unresolved waterfall result. */
export interface ApprovalPrompt {
  readonly kind: 'approval'
  readonly request: ApprovalUiRequest
  readonly resolve: (outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable') => void
}

/** One question-answer editor inside a request batch. */
export interface QuestionProgress {
  readonly question: AskUserQuestionItem
  index: number
  mode: 'options' | 'custom'
  selected: Set<string>
  custom: string
}

/** Structured-question overlay and its unresolved waterfall result. */
export interface QuestionPrompt {
  readonly kind: 'question'
  readonly request: QuestionUiRequest
  readonly progress: QuestionProgress[]
  readonly answers: AskUserQuestionAnswerItem[]
  questionIndex: number
  readonly resolve: (answer: AskUserQuestionAnswer) => void
  readonly reject: (error: Error) => void
}

/** The `/status` panel's tabs, in the order Tab and the arrows walk them. */
export const STATUS_TABS = ['status', 'stats', 'context'] as const

/** One `/status` tab. */
export type StatusTab = typeof STATUS_TABS[number]

/** The `/status` panel: tabs over live Session readings, redrawn as they change. */
export interface StatusPanel {
  readonly kind: 'status'
  tab: StatusTab
}

/** The `/swarm board` panel: a snapshot of the board, taken when it opened. */
export interface SwarmPanel {
  readonly kind: 'swarm'
  readonly text: string
  /** First board row shown; Up/Down and PageUp/PageDown move it. */
  offset: number
}

/** Current modal interaction, if any. */
export type Overlay = SessionPicker | ModelPicker | QueuePicker | StatusPanel | SwarmPanel | ApprovalPrompt | QuestionPrompt

/** A model and reasoning depth named on the command line (`--model`, `--effort`). */
export interface LaunchModel {
  readonly model?: string | undefined
  readonly effort?: string | undefined
}

/**
 * Resolve `--model` and `--effort` against the Host's catalog.
 *
 * `--model` is `<provider>/<model>` as `/status` prints it, or the model id alone when one
 * provider carries it. `--effort` names one of that model's reasoning depths, by id or name;
 * without `--model` it applies to the default model.
 * @param catalog - host model catalog.
 * @param launch - the requested model and depth.
 * @returns the route and depth to select, or a message naming what is wrong.
 */
export function resolveLaunchModel(
  catalog: ModelCatalog,
  launch: LaunchModel,
): { readonly choice: ModelChoice; readonly effort?: string } | { readonly error: string } {
  const choices = modelChoices(catalog)
  let choice: ModelChoice | undefined
  if (launch.model === undefined) {
    const current = catalog.default
    choice = choices.find(item => item.provider === current.provider && item.model === current.model)
    if (choice === undefined) return { error: 'the Host has no default model to apply --effort to; pass --model as well' }
  } else {
    const wanted = launch.model
    const exact = choices.filter(item => `${item.provider}/${item.model}` === wanted)
    const matches = exact.length > 0 ? exact : choices.filter(item => item.model === wanted)
    if (matches.length === 0) return { error: `unknown model ${wanted}; /model lists the available ones` }
    if (matches.length > 1) {
      return { error: `model ${wanted} is offered by several providers; name one of ${matches.map(item => `${item.provider}/${item.model}`).join(', ')}` }
    }
    choice = matches[0]
  }
  if (choice === undefined) return { error: 'no model selected' }
  if (launch.effort === undefined) return { choice }
  const wanted = launch.effort.toLowerCase()
  const effort = choice.efforts.find(item => item.id.toLowerCase() === wanted || item.name.toLowerCase() === wanted)
  if (effort === undefined) {
    const offered = choice.efforts.map(item => item.id).join(', ')
    return { error: `${choice.provider}/${choice.model} has no reasoning depth ${launch.effort}${offered === '' ? '' : `; choose ${offered}`}` }
  }
  return { choice, effort: effort.id }
}

/**
 * Flatten a model catalog into picker rows, carrying each route's reasoning depths.
 * @param catalog - host model catalog.
 * @returns one row per model, in catalog order.
 */
export function modelChoices(catalog: ModelCatalog): readonly ModelChoice[] {
  return catalog.groups.flatMap(group => group.models.map(model => ({
    provider: group.id,
    providerName: group.name,
    model: model.id,
    modelName: model.name,
    efforts: (model.reasoning?.efforts ?? []).map(effort => ({
      id: effort.id,
      name: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
    })),
    ...(model.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
  })))
}

/**
 * The effort index to highlight for one route.
 * @param choice - route whose depths are offered.
 * @param current - depth already selected for this Session, if any.
 * @returns the index of the current default depth, else the host default, else the first.
 */
export function defaultEffortIndex(choice: ModelChoice, current?: string): number {
  const wanted = current ?? choice.defaultEffort
  if (wanted === undefined) return 0
  const found = choice.efforts.findIndex(effort => effort.id === wanted)
  return found < 0 ? 0 : found
}

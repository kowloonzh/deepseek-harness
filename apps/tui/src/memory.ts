/**
 * What the TUI and its memory Host plugin share: the Host command behind `/memory`, its requests,
 * and the status it answers with.
 *
 * The plugin (`host/memory.ts`) keeps one memory folder per `DSH_HOME`, fills it from past Sessions
 * in the background, and adds its summary to each new Session. The TUI only reads its status and
 * starts work through the command.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** The Host command behind `/memory`; the TUI hides it from menus and the transcript. */
export const MEMORY_COMMAND = 'tui-memory'

/** Set to `off` to stop the TUI from writing the memory plugin entry into the profile patch. */
export const MEMORY_ENV = 'DSH_TUI_MEMORY'

/** Set by the TUI in the environment of a Host it starts for itself, which exits with the TUI. */
export const OWNED_HOST_ENV = 'DSH_TUI_OWNED_HOST'

/** One `/memory` request, sent to the Host command as JSON. */
export type MemoryCommandRequest =
  | { readonly op: 'status' }
  | { readonly op: 'run' }
  | { readonly op: 'note'; readonly text: string }

/** What one background pass last did. */
export interface MemoryPassReport {
  /** When the pass ended, in epoch milliseconds. */
  readonly at: number
  /** `ok` when it finished, `skipped` when another Host held the work, `failed` otherwise. */
  readonly outcome: 'ok' | 'skipped' | 'failed'
  /** One line on what the pass did or why it failed. */
  readonly detail: string
}

/** The memory state the `/memory` command reports. */
export interface MemoryStatus {
  /** Absolute memory folder. */
  readonly root: string
  /** Whether `memory_summary.md` exists, so new Sessions get memory. */
  readonly hasSummary: boolean
  /** Sessions with an extracted memory. */
  readonly extracted: number
  /** Sessions the last consolidation used. */
  readonly selected: number
  /** Notes written with `/memory note` that a consolidation has not taken in yet. */
  readonly pendingNotes: number
  /** Sessions waiting for a retry after a failed extraction. */
  readonly failing: number
  /** Sessions whose extraction failed too often; they are tried again after new activity. */
  readonly gaveUp: number
  /** Whether a pass runs in this Host now. */
  readonly running: boolean
  /** The latest extraction pass of this Host. */
  readonly extraction?: MemoryPassReport | undefined
  /** The latest consolidation, by any Host. */
  readonly consolidation?: MemoryPassReport | undefined
}

/**
 * Parse the argument text of `/memory`.
 * @param text - what follows `/memory`.
 * @returns the request, or undefined when the text is not one.
 */
export function parseMemoryArguments(text: string): MemoryCommandRequest | undefined {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === 'status') return { op: 'status' }
  if (trimmed === 'run') return { op: 'run' }
  const note = /^note(?:\s+([\s\S]*))?$/u.exec(trimmed)
  if (note === null) return undefined
  const body = (note[1] ?? '').trim()
  return body === '' ? undefined : { op: 'note', text: body }
}

/**
 * Read a request the Host command received.
 * @param text - the command's raw input.
 * @returns the request, or undefined when it is not valid JSON for one.
 */
export function parseMemoryCommandRequest(text: string): MemoryCommandRequest | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // Not JSON: not a request from this TUI.
    void error
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { op, text: body } = value as { readonly op?: unknown; readonly text?: unknown }
  if (op === 'status' || op === 'run') return { op }
  if (op === 'note' && typeof body === 'string' && body.trim() !== '') return { op, text: body.trim() }
  return undefined
}

/**
 * The default memory folder: `memory/` under `DSH_HOME` (`~/.dsh` when unset).
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns the absolute folder.
 */
export function defaultMemoryRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'memory')
}

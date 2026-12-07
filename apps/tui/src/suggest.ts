/**
 * Wiring for the TUI's Host plugins: the composer's next-prompt suggestion command and the
 * `/loop` wakeup tool, each loaded by one entry in the Web profile patch.
 *
 * The TUI writes the entry at each launch. The profile reloads its patch live, so a Host that is
 * already running picks up the plugin, and one started later loads it with the profile. Writing is
 * idempotent: the entry lives between two marker lines the TUI owns, is left alone when current,
 * and has its plugin path rewritten in place when the plugin moved. Nothing else is touched,
 * including a `config:` the operator added inside the markers.
 */

import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The Host command that returns a suggestion; the TUI hides it from menus and the transcript. */
export const NEXT_PROMPT_COMMAND = 'tui-next-prompt'

/** Set to `off` to stop the TUI from writing the profile entry and asking for suggestions. */
export const SUGGEST_ENV = 'DSH_TUI_SUGGEST'

const WRITE_ATTEMPTS = 3

/** One Host plugin the TUI keeps in the Web profile patch, between two marker lines it owns. */
export interface HostPluginEntry {
  /** Loader entry id. */
  readonly id: string
  /** File name of the built plugin under `lib/host/`. */
  readonly file: string
  readonly begin: string
  readonly end: string
}

/** The plugin serving composer suggestions. */
export const NEXT_PROMPT_ENTRY: HostPluginEntry = {
  id: NEXT_PROMPT_COMMAND,
  file: 'next-prompt.js',
  begin: '# >>> dsh tui: next-prompt suggestions (kept current by dsh tui; DSH_TUI_SUGGEST=off stops it)',
  end: '# <<< dsh tui: next-prompt suggestions',
}

/** The plugin serving the self-paced `/loop` tool. */
export const LOOP_ENTRY: HostPluginEntry = {
  id: 'tui-loop',
  file: 'loop.js',
  begin: '# >>> dsh tui: /loop wakeup tool (kept current by dsh tui)',
  end: '# <<< dsh tui: /loop wakeup tool',
}

/** What ensuring the entry did. */
export type EnsureOutcome = 'unchanged' | 'added' | 'updated' | 'skipped'

/**
 * A built Host plugin beside this module, such as `lib/host/next-prompt.js` next to the bundle.
 * @param moduleUrl - `import.meta.url` of the running TUI module.
 * @param entry - the plugin.
 * @returns the absolute plugin path, or undefined when this build has none (source runs, tests).
 */
export function bundledPluginPath(moduleUrl: string = import.meta.url, entry: HostPluginEntry = NEXT_PROMPT_ENTRY): string | undefined {
  if (!moduleUrl.startsWith('file:')) return undefined
  const path = join(dirname(fileURLToPath(moduleUrl)), 'host', entry.file)
  return existsSync(path) ? path : undefined
}

/**
 * The Web profile's own patch layer.
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns the absolute patch path.
 */
export function webProfilePatchPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'profiles', 'web', 'cordis.patch.yml')
}

/**
 * The marked block that loads the plugin.
 * @param pluginPath - absolute path of the built plugin.
 * @param entry - the plugin.
 * @returns the block, ending with a newline.
 */
export function entryBlock(pluginPath: string, entry: HostPluginEntry = NEXT_PROMPT_ENTRY): string {
  return [
    entry.begin,
    '- insert:',
    `    - id: ${entry.id}`,
    // A JSON string is a valid YAML double-quoted scalar, whatever the path holds.
    `      name: ${JSON.stringify(pluginPath)}`,
    entry.end,
    '',
  ].join('\n')
}

/**
 * The patch text with the block current.
 * @param text - the patch as it stands ('' when the file does not exist).
 * @param pluginPath - absolute path of the built plugin.
 * @param entry - the plugin.
 * @returns the new text and what changed; text is undefined when nothing should be written.
 */
export function withEntry(
  text: string,
  pluginPath: string,
  entry: HostPluginEntry = NEXT_PROMPT_ENTRY,
): { readonly text?: string; readonly outcome: EnsureOutcome } {
  const block = entryBlock(pluginPath, entry)
  const lines = text.split('\n')
  const begin = lines.indexOf(entry.begin)
  const end = lines.indexOf(entry.end)
  if (begin < 0 && end < 0) {
    // An entry the operator wrote by hand wins over ours.
    if (new RegExp(`^\\s*-?\\s*id:\\s*["']?${entry.id}["']?\\s*$`, 'mu').test(text)) return { outcome: 'skipped' }
    const separator = text === '' || text.endsWith('\n') ? '' : '\n'
    return { text: `${text}${separator}${block}`, outcome: 'added' }
  }
  // A half-removed block was edited by hand: leave the file to the operator.
  if (begin < 0 || end < begin) return { outcome: 'skipped' }
  // Inside the block only the plugin path is ours: a `config:` the operator added stays.
  const body = lines.slice(begin + 1, end)
  const at = body.findIndex(line => /^\s+name:/u.test(line))
  if (at < 0 || !body.some(line => line.trim() === `- id: ${entry.id}`)) return { outcome: 'skipped' }
  const indent = /^\s*/u.exec(body[at] ?? '')?.[0] ?? ''
  const nameLine = `${indent}name: ${JSON.stringify(pluginPath)}`
  // A Host that saves this file (a model choice becomes the default) re-serializes it and folds
  // a long quoted path onto more-indented continuation lines; they belong to the value too.
  let span = 1
  while (at + span < body.length && /^\s/u.test(body[at + span] ?? '')
    && (/^\s*/u.exec(body[at + span] ?? '')?.[0].length ?? 0) > indent.length) span += 1
  if (span === 1 && body[at] === nameLine) return { outcome: 'unchanged' }
  const next = [...lines.slice(0, begin + 1 + at), nameLine, ...lines.slice(begin + 1 + at + span)].join('\n')
  return { text: next, outcome: 'updated' }
}

/**
 * Make the Web profile load the next-prompt plugin; see {@link ensureHostPluginEntry}.
 * @param pluginPath - absolute path of the built plugin.
 * @param patchPath - the profile patch to keep current; defaults to the Web profile's under `env`.
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns what was done.
 */
export function ensureNextPromptEntry(
  pluginPath: string,
  patchPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): EnsureOutcome {
  return ensureHostPluginEntry(NEXT_PROMPT_ENTRY, pluginPath, patchPath, env)
}

/**
 * Make the Web profile load a plugin, writing its patch only when the entry is missing or stale.
 * The write goes through a temporary file and a rename, so a Host reloading the patch never reads
 * half of it; when another TUI changed the file meanwhile, the read and merge start over.
 * @param entry - the plugin.
 * @param pluginPath - absolute path of the built plugin.
 * @param patchPath - the profile patch to keep current; defaults to the Web profile's under `env`.
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns what was done; 'skipped' when there is no Web profile or the block was hand-edited.
 */
export function ensureHostPluginEntry(
  entry: HostPluginEntry,
  pluginPath: string,
  patchPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): EnsureOutcome {
  patchPath ??= webProfilePatchPath(env)
  // Only a profile that exists is extended; the TUI never creates one.
  if (!existsSync(join(dirname(patchPath), 'package.json'))) return 'skipped'
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const before = readText(patchPath)
    const { text, outcome } = withEntry(before ?? '', pluginPath, entry)
    if (text === undefined) return outcome
    const temporary = `${patchPath}.${String(process.pid)}.tui-tmp`
    const mode = before === undefined ? 0o644 : statSync(patchPath).mode & 0o777
    writeFileSync(temporary, text, { mode })
    if (readText(patchPath) !== before) {
      unlinkSync(temporary)
      continue
    }
    renameSync(temporary, patchPath)
    return outcome
  }
  return 'skipped'
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

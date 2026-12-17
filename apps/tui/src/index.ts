/** `dsh tui` entrypoint: connect to the web profile or start its host. */

import { readFileSync } from 'node:fs'
import { TuiApp, interactionHandlers, parseTuiArguments } from './app.ts'
import { safeUrl, TuiError } from './error.ts'
import {
  normalizeEntryUrl,
  spawnWebHost,
  type WebHost,
} from './host.ts'
import { describeRunning } from './running.ts'
import { TuiRemoteClient, type RemoteInteractionHandlers } from './remote.ts'
import { MEMORY_ENV, OWNED_HOST_ENV } from './memory.ts'
import { bundledPluginPath, ensureHostPluginEntry, ensureNextPromptEntry, isLoopbackUrl, LOOP_ENTRY, MEMORY_ENTRY, SUGGEST_ENV, SWARM_ENTRY } from './suggest.ts'

/** Inputs supplied by the CLI launcher and overridable by tests. */
export interface RunTuiOptions {
  readonly args: readonly string[]
  readonly entrypoint?: string | undefined
  readonly execArgv?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly stdin?: NodeJS.ReadStream
  readonly stdout?: NodeJS.WriteStream
  readonly stderr?: NodeJS.WriteStream
  /** How the user invoked the TUI, for help and messages: `dsh tui` (default) or `dsh-tui`. */
  readonly command?: string
}

const help = (command: string): string => `Usage: ${command} [--resume [session-id]] [--prompt <text>]
       [--model <provider/model>] [--effort <depth>]
       ${command} --running

Run the terminal frontend against the normal web profile.

No TUI profile is created. If DSH_URL is unset, this command starts
\`dsh web --no-open --port 0\` on an available loopback port and uses the
authenticated URL it prints.

Options:
  -r, --resume [id]  open the newest Session or the named Session
  -p, --prompt <t>   submit <t> as the first prompt, then exit when the turn ends
  -m, --model <m>    select model <m> for the Session: <provider>/<model> as /status
                     shows it, or the model id alone when one provider offers it
  -e, --effort <d>   select reasoning depth <d> (low, high, max, ... as /model lists them);
                     without --model it applies to the default model. With --prompt, a
                     model or depth that cannot be selected stops before anything is sent
      --running      print the Sessions of the DSH_URL Host that have a running turn or
                     running subagents, one per line, and exit; needs no terminal
  -h, --help         show this help

Environment:
  DSH_URL   tokenized dsh web URL, for example http://127.0.0.1:3080/?token=...
`

/**
 * Run the TUI until exit or failure.
 * @param options - launcher arguments, streams, environment, and host process identity.
 * @returns process exit code.
 */
export async function runTui(options: RunTuiOptions): Promise<number> {
  const parsed = parseTuiArguments(options.args)
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  const command = options.command ?? 'dsh tui'
  if (parsed.help) {
    stdout.write(help(command))
    return 0
  }
  if (parsed.running === true) return await printRunning((options.env ?? process.env).DSH_URL, { stdout, stderr, command })
  const stdin = options.stdin ?? process.stdin
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new TuiError('TUI_NOT_TTY', `${command} requires an interactive terminal on stdin and stdout`)
  }

  let host: WebHost | undefined
  let remote: TuiRemoteClient | undefined
  let app: TuiApp | undefined
  try {
    const env = options.env ?? process.env
    const configured = env.DSH_URL
    const handlers: RemoteInteractionHandlers = {
      approval: request => app === undefined
        ? Promise.reject(new Error('TUI is still starting'))
        : interactionHandlers(app).approval(request),
      question: request => app === undefined
        ? Promise.reject(new Error('TUI is still starting'))
        : interactionHandlers(app).question(request),
      answers: sessionId => app?.showsSession(sessionId) === true,
      sessionStatus: (sessionId, running) => { app?.setRunning(sessionId, running) },
      sessionError: (sessionId, message) => { app?.remoteError(sessionId, message) },
    }
    ensureSuggestions(options.env ?? process.env, configured)
    ensureLoopTool(options.env ?? process.env, configured)
    ensureMemory(options.env ?? process.env, configured)
    ensureSwarm(options.env ?? process.env, configured)
    // The host starts and connects behind the first frame instead of in front of it.
    const connecting = (async () => {
      host = configured === undefined || configured.trim() === ''
        ? await spawnWebHost({
          entrypoint: options.entrypoint ?? requireEntrypoint(),
          execArgv: options.execArgv ?? process.execArgv,
          // The Host ends with this TUI; its memory plugin waits longer before background work.
          env: { ...options.env ?? process.env, [OWNED_HOST_ENV]: '1' },
        })
        : {
          ...normalizeEntryUrl(configured),
          close: async () => {},
        }
      remote = await TuiRemoteClient.connect(host, handlers)
      return remote
    })()
    // A Host that restarts writes its new tokenized URL here (`dsh-host` does); a dropped
    // connection reads it to log in to the new Host, since the old login is no good there.
    const urlFile = env.DSH_URL_FILE
    let currentUrl = configured?.trim()
    const reconnect = configured === undefined || configured.trim() === '' || urlFile === undefined || urlFile === ''
      ? undefined
      : async (): Promise<TuiRemoteClient | undefined> => {
        let url: string
        try {
          url = readFileSync(urlFile, 'utf8').trim()
        } catch {
          return undefined
        }
        if (url === '' || url === currentUrl) return undefined
        const next = await TuiRemoteClient.connect({ ...normalizeEntryUrl(url), close: async () => {} }, handlers)
        currentUrl = url
        remote = next
        return next
      }
    // Quitting during startup leaves this unawaited; its failure is reported through `run`.
    connecting.catch(() => {})
    return await TuiApp.run({
      remote: connecting,
      // A host still starting is waited for, so quitting early cannot leave it behind.
      hostClose: async () => {
        await connecting.catch(() => {})
        await host?.close()
      },
      resume: parsed.resume,
      prompt: parsed.prompt,
      launchModel: { model: parsed.model, effort: parsed.effort },
      reconnect,
      stdin,
      stdout,
      env: options.env ?? process.env,
      onApp: (created) => { app = created },
      command,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr.write(`${command}: ${message}\n`)
    if (error instanceof TuiError && error.code === 'CONNECT_FAILED' && host !== undefined) {
      stderr.write(`${command}: host ${safeUrl(host.origin)}\n`)
    }
    return 1
  } finally {
    await remote?.close().catch(() => {})
    await host?.close().catch(() => {})
  }
}

/** `--running`: exit code 0 says the list is complete, also when it is empty. */
async function printRunning(
  url: string | undefined,
  { stdout, stderr, command }: { readonly stdout: NodeJS.WriteStream; readonly stderr: NodeJS.WriteStream; readonly command: string },
): Promise<number> {
  if (url === undefined || url.trim() === '') {
    stderr.write(`${command}: --running needs DSH_URL\n`)
    return 2
  }
  let remote: TuiRemoteClient | undefined
  try {
    remote = await TuiRemoteClient.connect({ ...normalizeEntryUrl(url), close: async () => {} }, {
      approval: () => Promise.reject(new Error('--running answers no approvals')),
      question: () => Promise.reject(new Error('--running answers no questions')),
      answers: () => false,
    })
    for (const line of describeRunning(await remote.listSessions())) stdout.write(`${line}\n`)
    return 0
  } catch (error) {
    stderr.write(`${command}: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    await remote?.close().catch(() => {})
  }
}

function requireEntrypoint(): string {
  const entrypoint = process.argv[1]
  if (entrypoint === undefined) throw new TuiError('HOST_START_FAILED', 'cannot locate the dsh entrypoint')
  return entrypoint
}

export { TuiError } from './error.ts'

/**
 * Keep the Web profile loading the next-prompt plugin, for a Host on this machine. A failure
 * only costs the suggestions, so it never stops the TUI.
 * @param env - launcher environment.
 * @param configured - the DSH_URL in use, if any.
 */
function ensureSuggestions(env: NodeJS.ProcessEnv, configured: string | undefined): void {
  if (env[SUGGEST_ENV] === 'off') return
  if (configured !== undefined && configured.trim() !== '' && !isLoopbackUrl(configured)) return
  const plugin = bundledPluginPath()
  if (plugin === undefined) return
  try {
    ensureNextPromptEntry(plugin, undefined, env)
  } catch {
    // The profile stays as it was; the TUI runs without suggestions.
  }
}

/**
 * Keep the Web profile loading the `/loop` wakeup tool, for a Host on this machine. A failure
 * only costs self-paced loops, so it never stops the TUI.
 * @param env - launcher environment.
 * @param configured - the DSH_URL in use, if any.
 */
function ensureLoopTool(env: NodeJS.ProcessEnv, configured: string | undefined): void {
  if (configured !== undefined && configured.trim() !== '' && !isLoopbackUrl(configured)) return
  const plugin = bundledPluginPath(import.meta.url, LOOP_ENTRY)
  if (plugin === undefined) return
  try {
    ensureHostPluginEntry(LOOP_ENTRY, plugin, undefined, env)
  } catch (error) {
    // The profile stays as it was; a self-paced loop then finds no wakeup tool.
    void error
  }
}

/**
 * Keep the Web profile loading the memory plugin, for a Host on this machine. A failure only
 * costs memory, so it never stops the TUI.
 * @param env - launcher environment.
 * @param configured - the DSH_URL in use, if any.
 */
function ensureMemory(env: NodeJS.ProcessEnv, configured: string | undefined): void {
  if (env[MEMORY_ENV] === 'off') return
  if (configured !== undefined && configured.trim() !== '' && !isLoopbackUrl(configured)) return
  const plugin = bundledPluginPath(import.meta.url, MEMORY_ENTRY)
  if (plugin === undefined) return
  try {
    ensureHostPluginEntry(MEMORY_ENTRY, plugin, undefined, env)
  } catch (error) {
    // The profile stays as it was; Sessions then run without memory.
    void error
  }
}

/**
 * Keep the Web profile loading the `/swarm` plugin, for a Host on this machine. A failure only
 * costs `/swarm`, so it never stops the TUI.
 * @param env - launcher environment.
 * @param configured - the DSH_URL in use, if any.
 */
function ensureSwarm(env: NodeJS.ProcessEnv, configured: string | undefined): void {
  if (configured !== undefined && configured.trim() !== '' && !isLoopbackUrl(configured)) return
  const plugin = bundledPluginPath(import.meta.url, SWARM_ENTRY)
  if (plugin === undefined) return
  try {
    ensureHostPluginEntry(SWARM_ENTRY, plugin, undefined, env)
  } catch (error) {
    // The profile stays as it was; `/swarm` then reports that the Host has no plugin.
    void error
  }
}

export { DSH_PACKAGE, resolveDshEntrypoint, runStandalone } from './standalone.ts'

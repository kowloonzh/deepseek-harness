/**
 * `/agy`, `/codex`, and `/claude`: hand one subtask to an external coding agent.
 *
 * The terminal sends the Session's model an instruction to write a self-contained prompt for the
 * agent and run it through `bin/dsh-delegate.sh` with its shell tool, so the agent's report lands
 * in the Session log and the model checks it before answering. The script runs on the Host, so
 * these commands exist only while the Host shares this machine.
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** External agents the terminal can delegate to, each also the command name. */
export const DELEGATE_AGENTS = ['agy', 'codex', 'claude'] as const

/** One external agent a delegation command runs. */
export type DelegateAgent = (typeof DELEGATE_AGENTS)[number]

/** The Herdr pane of this terminal; the delegated run opens a new tab in its workspace. */
export interface DelegateHerdr {
  readonly pane: string
  readonly bin: string
  readonly socket: string
}

/** Inputs of one delegation instruction. */
export interface DelegateRequest {
  readonly agent: DelegateAgent
  /** The subtask as the user typed it after the command name. */
  readonly task: string
  /** Absolute path of `dsh-delegate.sh`. */
  readonly script: string
  /** Directory the agent works in: the terminal's working directory. */
  readonly cwd: string
  /** Present when this terminal runs inside a Herdr pane. */
  readonly herdr: DelegateHerdr | undefined
}

/**
 * Whether a slash command name is a delegation command.
 * @param name - command name without the leading `/`.
 * @returns true for `agy`, `codex`, and `claude`.
 */
export function isDelegateAgent(name: string): name is DelegateAgent {
  return DELEGATE_AGENTS.some(agent => agent === name)
}

/**
 * The delegation script shipped beside this module's package root.
 * @param moduleUrl - URL of the calling module; `src/` and the bundled `lib/` both sit one level below the root.
 * @returns the absolute script path, or undefined when the package does not include it.
 */
export function delegateScriptPath(moduleUrl: string = import.meta.url): string | undefined {
  if (!moduleUrl.startsWith('file:')) return undefined
  const path = join(dirname(fileURLToPath(moduleUrl)), '..', 'bin', 'dsh-delegate.sh')
  return existsSync(path) ? path : undefined
}

/**
 * The Herdr pane this terminal runs in, read from the variables Herdr sets for its panes.
 * @param env - the terminal's environment.
 * @returns the pane, binary, and socket, or undefined outside Herdr.
 */
export function delegateHerdr(env: NodeJS.ProcessEnv): DelegateHerdr | undefined {
  const pane = env.HERDR_PANE_ID
  const bin = env.HERDR_BIN_PATH
  const socket = env.HERDR_SOCKET_PATH
  if (env.HERDR_ENV !== '1' || !pane || !bin || !socket) return undefined
  return { pane, bin, socket }
}

/**
 * Quote one shell word with single quotes.
 * @param value - the raw word.
 * @returns the word, safe to paste into a POSIX shell command line.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", '\'\\\'\'')}'`
}

/**
 * The instruction the Session's model receives for one delegation command.
 * @param request - agent, subtask, script, working directory, and optional Herdr pane.
 * @returns prompt text sent as an ordinary user message.
 */
export function delegatePrompt(request: DelegateRequest): string {
  const { agent, task, script, cwd, herdr } = request
  const words = [
    'bash', shellQuote(script),
    '--agent', agent,
    '--cwd', shellQuote(cwd),
    ...(herdr === undefined
      ? []
      : ['--herdr-pane', shellQuote(herdr.pane), '--herdr-bin', shellQuote(herdr.bin), '--herdr-socket', shellQuote(herdr.socket)]),
  ]
  const where = herdr === undefined
    ? 'It runs the agent headless.'
    : 'It runs the agent in a new Herdr tab, opened without taking focus, so I can watch it; the tab closes when the agent exits.'
  return [
    `/${agent}: delegate the following subtask to the external \`${agent}\` coding agent and report the result back to me.`,
    '',
    'Subtask:',
    task,
    '',
    'Steps:',
    `1. Write a complete, self-contained prompt for ${agent}. It sees nothing of this conversation, only that prompt, so include: the goal; the working directory; the context you already have (relevant files, decisions, constraints, project rules); the expected deliverable; how to verify it; what it may change and what it must not touch. End the prompt by asking for a concise final report: what was done, files changed, verification run and its results, open issues. Write it in the language of the subtask.`,
    '2. Start it with your shell tool as a background job (the default timeout is one hour; pass `--timeout <seconds>` for longer work):',
    '',
    '```sh',
    `${words.join(' ')} <<'DSH_DELEGATE_PROMPT'`,
    '<your prompt>',
    'DSH_DELEGATE_PROMPT',
    '```',
    '',
    `   ${where} The output ends with the agent's final report and the run directory holding prompt.md, result.md, and run.log. A non-zero exit means the agent failed, timed out (124), or its tab was closed (125).`,
    `3. Do not wait for it: do not call job_output on it in this turn. Tell me in one line that ${agent} is running and end your turn, so I can keep working with you meanwhile. When the job finishes, its completion notice opens a new turn; read the full output with job_output if the notice is truncated.`,
    '4. Until then, do not edit files the subtask covers. When it finishes, check its report against the actual result (diff, test output, generated files) instead of trusting it, then tell me what was done, what you verified, and what is left.',
    'If background jobs are unavailable, run it in the foreground and wait instead.',
  ].join('\n')
}

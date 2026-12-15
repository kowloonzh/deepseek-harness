/** `/agy`, `/codex`, `/claude` instructions and the shipped delegation script. */

import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  delegateCommandOfText,
  delegateHerdr,
  delegatePrompt,
  delegateRunDir,
  delegateScriptPath,
  isDelegateAgent,
  shellQuote,
} from '../src/delegate.ts'
import { commandArgumentHint, terminalCommandName } from '../src/app.ts'

const HERDR_ENV = {
  HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1',
  HERDR_BIN_PATH: '/fixture/herdr', HERDR_SOCKET_PATH: '/fixture/herdr.sock',
}

describe('delegation commands', () => {
  it('are terminal commands that take a task', () => {
    for (const agent of ['agy', 'codex', 'claude']) {
      expect(isDelegateAgent(agent)).toBe(true)
      expect(terminalCommandName(`/${agent} fix the build`)).toBe(agent)
      expect(commandArgumentHint(`/${agent} `)).toBe('<task>')
    }
    expect(isDelegateAgent('claude-api')).toBe(false)
    expect(terminalCommandName('/claude-api')).toBeUndefined()
  })

  it('read the Herdr pane only when Herdr identifies it fully', () => {
    expect(delegateHerdr(HERDR_ENV)).toEqual({ pane: 'w1:p1', bin: '/fixture/herdr', socket: '/fixture/herdr.sock' })
    expect(delegateHerdr({ ...HERDR_ENV, HERDR_ENV: '0' })).toBeUndefined()
    expect(delegateHerdr({ ...HERDR_ENV, HERDR_PANE_ID: '' })).toBeUndefined()
  })

  it('quote shell words with single quotes', () => {
    expect(shellQuote("/tmp/it's here")).toBe('\'/tmp/it\'\\\'\'s here\'')
    expect(execFileSync('sh', ['-c', `printf %s ${shellQuote("a'b $c")}`], { encoding: 'utf8' })).toBe("a'b $c")
  })

  it('tell the model to write the prompt and run the script, with the Herdr pane when present', () => {
    const base = { agent: 'codex', task: 'add a unit test for parse()', script: '/pkg/bin/dsh-delegate.sh', cwd: '/work/repo', runDir: '/state/run-1' } as const
    const headless = delegatePrompt({ ...base, herdr: undefined })
    expect(headless).toContain('add a unit test for parse()')
    expect(headless).toContain('bash \'/pkg/bin/dsh-delegate.sh\' --agent codex --cwd \'/work/repo\' --run-dir \'/state/run-1\' <<\'DSH_DELEGATE_PROMPT\'')
    // The reply names the prompt file and summarizes the prompt, so the user sees what the agent got.
    expect(headless).toContain('give the prompt file /state/run-1/prompt.md, and summarize the prompt you wrote')
    expect(headless).toContain('It runs the agent headless.')
    // The turn ends after starting the job, so the Session takes other messages while the agent runs.
    expect(headless).toContain('Do not wait for it')
    expect(headless).toContain('completion notice opens a new turn')
    expect(headless).not.toContain('--herdr-pane')
    const visible = delegatePrompt({ ...base, herdr: { pane: 'w1:p1', bin: '/fixture/herdr', socket: '/fixture/herdr.sock' } })
    expect(visible).toContain('--herdr-pane \'w1:p1\' --herdr-bin \'/fixture/herdr\' --herdr-socket \'/fixture/herdr.sock\' <<\'DSH_DELEGATE_PROMPT\'')
    expect(visible).toContain('new Herdr tab')
    // The heredoc terminator must start its own line to end the prompt.
    expect(visible.split('\n')).toContain('DSH_DELEGATE_PROMPT')
  })

  it('show a delegation instruction as the command typed', () => {
    const task = 'review it\n\nSteps:\n1. keep this line'
    const text = delegatePrompt({ agent: 'agy', task, script: '/pkg/bin/dsh-delegate.sh', cwd: '/work', herdr: undefined, runDir: '/state/run-1' })
    expect(delegateCommandOfText(text)).toBe(`/agy ${task}`)
    expect(delegateCommandOfText('/agy: something else')).toBe('/agy: something else')
    expect(delegateCommandOfText('plain prompt')).toBe('plain prompt')
  })

  it('choose a new run directory under the state folder', () => {
    const now = new Date(2026, 11, 15, 9, 5, 7)
    const dir = delegateRunDir({ XDG_STATE_HOME: '/xdg' }, 'codex', now)
    expect(dir).toMatch(/^[/\\]xdg[/\\]dsh-delegate[/\\]20261215-090507-codex-[0-9a-f]{6}$/u)
    expect(delegateRunDir({ XDG_STATE_HOME: '/xdg' }, 'codex', now)).not.toBe(dir)
    expect(delegateRunDir({ XDG_STATE_HOME: 'relative' }, 'agy', now)).toContain(join('.local', 'state', 'dsh-delegate'))
  })

  it('find the script from both src/ and lib/', () => {
    const script = delegateScriptPath()
    expect(script).toMatch(/[/\\]bin[/\\]dsh-delegate\.sh$/u)
    const root = join(script ?? '', '..', '..')
    expect(delegateScriptPath(pathToFileURL(join(root, 'lib', 'index.js')).href)).toBe(script)
    expect(delegateScriptPath('http://example.invalid/index.js')).toBeUndefined()
  })
})

describe.skipIf(process.platform === 'win32')('dsh-delegate.sh', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function fixture(agentBody: string): { readonly env: NodeJS.ProcessEnv; readonly work: string } {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-delegate-'))
    dirs.push(dir)
    const bin = join(dir, 'bin')
    const work = join(dir, 'work')
    mkdirSync(bin)
    mkdirSync(work)
    for (const agent of ['claude', 'agy', 'codex']) {
      writeFileSync(join(bin, agent), `#!/usr/bin/env bash\n${agentBody}\n`)
      chmodSync(join(bin, agent), 0o755)
    }
    return { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_STATE_HOME: join(dir, 'state') }, work }
  }

  function run(env: NodeJS.ProcessEnv, args: readonly string[], input: string) {
    return spawnSync('bash', [delegateScriptPath() ?? '', ...args], { env, input, encoding: 'utf8' })
  }

  it('runs a print-mode agent headless and prints its report and run directory', () => {
    const { env, work } = fixture('printf "args:%s|cwd:%s\\n" "$*" "$PWD"')
    const result = run(env, ['--agent', 'claude', '--cwd', work], 'do the thing')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`args:-p do the thing --output-format stream-json --verbose --dangerously-skip-permissions|cwd:${work}`)
    const dir = /run directory: (\S+)/u.exec(result.stdout)?.[1] ?? ''
    expect(readFileSync(join(dir, 'prompt.md'), 'utf8')).toBe('do the thing')
    expect(readFileSync(join(dir, 'exit-code'), 'utf8').trim()).toBe('0')
  })

  it('shows the text and tool calls of a stream-json run and reports its final answer', () => {
    const claude = [
      { type: 'system', subtype: 'init', cwd: '/w', model: 'm1' },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'a.txt\nb.txt', is_error: false }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Looked around.' }] } },
      { type: 'result', subtype: 'success', is_error: false, duration_ms: 2500, result: 'All done.' },
    ]
    const agy = [
      { event: 'init', init: { cwd: '/w' } },
      { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'make test' } } } },
      { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command', duration_seconds: 1.2 } },
      { event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Tests ' } },
      { event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'pass.' } },
      { event: 'result', result: { status: 'SUCCESS', response: 'Tests pass.', duration_seconds: 3 } },
      'not json',
    ]
    const lines = (events: readonly unknown[]) => events.map(event => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n')
    const { env, work } = fixture(`if [[ $0 == */claude ]]; then cat <<'EOF'\n${lines(claude)}\nEOF\nelse cat <<'EOF'\n${lines(agy)}\nEOF\nfi`)
    const claudeDir = join(work, '..', 'claude-run')
    const claudeRun = run(env, ['--agent', 'claude', '--cwd', work, '--run-dir', claudeDir], 'task')
    expect(claudeRun.status).toBe(0)
    expect(claudeRun.stdout).toContain('===== claude report (exit 0) =====\nAll done.\n')
    expect(readFileSync(join(claudeDir, 'progress.log'), 'utf8')).toBe(
      'claude started in /w (m1)\n▸ Bash: ls -la\n  ✓ a.txt\nLooked around.\nclaude finished: success 2.5s\n',
    )
    expect(readFileSync(join(claudeDir, 'events.jsonl'), 'utf8')).toBe(`${lines(claude)}\n`)
    const agyDir = join(work, '..', 'agy-run')
    const agyRun = run(env, ['--agent', 'agy', '--cwd', work, '--run-dir', agyDir], 'task')
    expect(agyRun.stdout).toContain('===== agy report (exit 0) =====\nTests pass.\n')
    expect(readFileSync(join(agyDir, 'progress.log'), 'utf8')).toBe(
      'agy started in /w\n▸ run_command: make test\n  ✓ run_command 1.2s\nTests pass.\nagy finished: SUCCESS 3.0s\nnot json\n',
    )
  })

  it('reads the final codex message from its output file and honors argument overrides', () => {
    const { env, work } = fixture([
      'out=""; while (($#)); do [[ $1 == -o ]] && out=$2; shift; done',
      'cat >/dev/null; printf "progress\\n" >&2; printf "final report\\n" >"$out"',
    ].join('\n'))
    const result = run({ ...env, DSH_DELEGATE_CODEX_ARGS: '--full-auto' }, ['--agent', 'codex', '--cwd', work], 'task')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('final report')
  })

  it('passes the agent failure through with the log tail', () => {
    const { env, work } = fixture('echo "boom" >&2; exit 3')
    const result = run(env, ['--agent', 'agy', '--cwd', work], 'task')
    expect(result.status).toBe(3)
    expect(result.stdout).toContain('agy report (exit 3)')
    expect(result.stdout).toContain('boom')
  })

  it('stops the agent at the timeout', () => {
    const { env, work } = fixture('sleep 30')
    const result = run(env, ['--agent', 'claude', '--cwd', work, '--timeout', '1'], 'task')
    expect(result.status).toBe(124)
    expect(result.stderr).toContain('timed out after 1s')
  }, 20_000)

  it('creates the run directory the caller names, and refuses one that exists', () => {
    const { env, work } = fixture('printf "ok\\n"')
    const runDir = join(work, '..', 'runs', 'one')
    const result = run(env, ['--agent', 'claude', '--cwd', work, '--run-dir', runDir], 'task')
    expect(result.status).toBe(0)
    expect(readFileSync(join(runDir, 'prompt.md'), 'utf8')).toBe('task')
    expect(result.stdout).toContain(`run directory: ${resolve(runDir)}`)
    const again = run(env, ['--agent', 'claude', '--cwd', work, '--run-dir', runDir], 'task')
    expect(again.status).toBe(2)
    expect(again.stderr).toContain('run directory already exists')
  })

  it('rejects unknown agents and empty prompts', () => {
    const { env, work } = fixture('exit 0')
    expect(run(env, ['--agent', 'gemini'], 'task').status).toBe(2)
    expect(run(env, ['--agent', 'claude', '--cwd', work], '  \n').status).toBe(2)
  })
})

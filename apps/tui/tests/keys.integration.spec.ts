/**
 * Keypress-level behaviour of the composer against a running turn.
 *
 * Every case writes the raw bytes a terminal sends, so the assertions cover the whole path
 * from escape sequence through the decoder to the Host call — the layer that differs between
 * keyboards and terminals, and the one a manual test cannot pin down.
 */

import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { TuiApp } from '../src/app.ts'
import { normalizeEntryUrl } from '../src/host.ts'
import { TuiRemoteClient } from '../src/remote.ts'

/** Keys a terminal can send, named by the gesture they stand for. */
const KEY = {
  /** Plain Enter is carriage return. */
  enter: '\r',
  tab: '\t',
  escape: '\u001b',
  /** Ctrl+Enter over the Kitty keyboard protocol. */
  ctrlEnter: '\u001b[13;5u',
} as const

/**
 * Mount the replay host and a terminal app on in-memory streams.
 * @param replay - whether the Host replays the recorded model turn; a case that never prompts
 *   the model goes without it, since an unconsumed recording fails the teardown.
 * @returns the running app, its input stream, the rendered text, and a teardown.
 */
async function mountTerminal(replay = true): Promise<{
  app: () => TuiApp
  input: PassThrough
  remote: TuiRemoteClient
  screen: () => string
  /** Every byte written to the terminal so far, escapes included. */
  written: () => string
  sessionId: string
  stop: () => Promise<void>
}> {
  const host = await launchWebScaffold({
    ...replay ? { replayFixture: resolve(import.meta.dirname, '../../../snapshots/web/live-interactions/session.v3.jsonl') } : {},
    compareReplaySession: false,
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const stdin = input as NodeJS.ReadStream
  const stdout = output as NodeJS.WriteStream
  stdin.setRawMode = () => stdin
  stdout.rows = 24
  stdout.columns = 120
  // Drain the byte stream so the app never blocks on a full pipe.
  let written = ''
  output.on('data', (chunk: Buffer) => { written += chunk.toString() })
  let app: TuiApp | undefined
  const remote = await TuiRemoteClient.connect({
    ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
  }, {
    approval: request => app?.requestApproval(request) ?? Promise.resolve('rejected'),
    question: request => app?.requestQuestion(request) ?? Promise.resolve({ answers: [] }),
    answers: () => true,
    sessionStatus: (id, running) => { app?.setRunning(id, running) },
    sessionError: (id, message) => { app?.remoteError(id, message) },
  })
  const sessionId = await remote.createSession(host.workspaceCwd)
  const running = TuiApp.run({
    remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
    onApp: (value) => { app = value },
  })
  return {
    app: () => {
      if (app === undefined) throw new Error('terminal app is not mounted')
      return app
    },
    input,
    remote,
    // The current frame, not the accumulated stream: a row that scrolled away must not keep
    // matching a later assertion.
    screen: () => (app?.screenLines() ?? []).join('\n').replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, ''),
    written: () => written,
    sessionId,
    stop: async () => {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      output.destroy()
      await host.close()
    },
  }
}

/**
 * Wait until the turn runs and its prompt has left the composer. The app ignores keys while a
 * prompt is being sent, and the running marker can appear before the Host confirms the prompt.
 * @param screen - reads the current frame.
 */
async function expectTurnAcceptsKeys(screen: () => string): Promise<void> {
  await expect.poll(() => {
    const frame = screen()
    return frame.includes('· running') && !frame.includes('sending queue:')
  }).toBe(true)
}

/**
 * Assert that one interrupt-and-send key submits the draft instead of queueing it.
 *
 * A submitted draft never appears as a dock row, and the transcript carries it, so the dock
 * staying free of it is what separates the gesture from Enter.
 * @param key - the raw bytes the key sends.
 */
async function expectSentDraftBreaksOut(key: string): Promise<void> {
  const terminal = await mountTerminal()
  try {
    await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
    terminal.input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
    await expectTurnAcceptsKeys(terminal.screen)
    terminal.input.write('sent at once')
    terminal.input.write(key)
    await expect.poll(() => terminal.screen()).not.toContain('queued: sent at once')
    await expect.poll(() => terminal.screen()).toContain('sent at once')
  } finally {
    await terminal.stop()
  }
}

describe('composer keys', () => {
  it('acts on keys pressed while a prompt is being sent, and only keeps their text when sending fails', async () => {
    const terminal = await mountTerminal(false)
    const sent: string[] = []
    let settle: { accept: () => void; fail: () => void } | undefined
    terminal.remote.prompt = (_sessionId, content, mode) => {
      sent.push(`${mode}: ${content.map(part => part.type === 'text' ? part.text : '').join('')}`)
      return new Promise((accept, reject) => {
        settle = { accept, fail: () => { reject(new Error('host refused')) } }
      })
    }
    const approve = (): Promise<unknown> => terminal.app().requestApproval({ toolName: 'bash', reason: 'needs approval' })
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      // Both messages and the rest go out or stay in order, one submission at a time.
      terminal.input.write('first\r')
      await expect.poll(() => sent).toHaveLength(1)
      terminal.input.write('secondx\u007f\rthird')
      expect(sent).toEqual(['queue: first'])
      settle?.accept()
      await expect.poll(() => sent).toEqual(['queue: first', 'steer: second'])
      settle?.accept()
      await expect.poll(() => terminal.screen()).toContain('❯ third')
      expect(sent).toHaveLength(2)

      // A failed send keeps its draft and adds the text below it; the held Enter resends nothing.
      terminal.input.write('\r')
      await expect.poll(() => sent).toHaveLength(3)
      terminal.input.write('fourth\r')
      settle?.fail()
      await expect.poll(() => terminal.screen()).toMatch(/❯ third[^\n]*\n[^\n]*fourth/u)
      expect(sent).toHaveLength(3)

      // An approval that opens first is not answered by the held Enter.
      terminal.input.write('\u0003')
      await expect.poll(() => terminal.screen()).not.toContain('fourth')
      terminal.input.write('fifth\r')
      await expect.poll(() => sent).toHaveLength(4)
      terminal.input.write('sixth\r')
      let answered = false
      void approve().then(() => { answered = true }, () => { answered = true })
      settle?.accept()
      await expect.poll(() => terminal.screen()).toContain('sixth')
      expect(answered).toBe(false)
      expect(sent).toHaveLength(4)
      terminal.input.write(KEY.escape)
      await expect.poll(() => answered).toBe(true)
      terminal.input.write('\u0003')
      await expect.poll(() => terminal.screen()).not.toContain('sixth')
    } finally {
      settle?.accept()
      await terminal.stop()
    }
  }, 60_000)

  it('moves between the rows of a draft with Up and Down, and walks history only from an empty or recalled one', async () => {
    const terminal = await mountTerminal(false)
    const up = '\u001b[A'
    const down = '\u001b[B'
    const empty = /│ ❯ +│/u
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      terminal.input.write('/help\r')
      await expect.poll(() => terminal.screen()).toContain('Shift+Enter')
      await expect.poll(() => terminal.screen()).toMatch(empty)

      // Shift+Enter breaks the line; typing after each move shows where the cursor went.
      terminal.input.write('one\u001b[13;2utwo')
      terminal.input.write(`${up}A`)
      await expect.poll(() => terminal.screen()).toMatch(/❯ oneA[^\n]*\n[^\n]*two/u)
      terminal.input.write(`${down}B`)
      await expect.poll(() => terminal.screen()).toMatch(/❯ oneA[^\n]*\n[^\n]*twoB/u)
      // Past the first row Up goes to the start, and more of it leaves the draft in place.
      terminal.input.write(`${up}${up}${up}C`)
      await expect.poll(() => terminal.screen()).toMatch(/❯ ConeA[^\n]*\n[^\n]*twoB/u)
      terminal.input.write(`${down}${down}${down}D`)
      await expect.poll(() => terminal.screen()).toMatch(/❯ ConeA[^\n]*\n[^\n]*twoBD/u)

      // An empty composer recalls the last message; at either end of it Down moves on.
      terminal.input.write('\u0003')
      await expect.poll(() => terminal.screen()).toMatch(empty)
      terminal.input.write(up)
      await expect.poll(() => terminal.screen()).toContain('❯ /help')
      terminal.input.write(down)
      await expect.poll(() => terminal.screen()).toMatch(empty)
    } finally {
      await terminal.stop()
    }
  }, 60_000)

  it('queues on Enter and only interrupts on Escape', async () => {
    const terminal = await mountTerminal()
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      // Start a turn and keep it running while the assertions press keys.
      terminal.input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
      await expectTurnAcceptsKeys(terminal.screen)

      // Enter never interrupts: whatever the turn is doing, the message is accepted without
      // stopping it, so the running marker must survive the keypress.
      terminal.input.write('queued row\r')
      await expect.poll(() => terminal.screen()).toContain('queued row')

      // Escape stops the turn.
      terminal.input.write(KEY.escape)
      await expect.poll(() => terminal.screen()).not.toContain('· running')

    } finally {
      await terminal.stop()
    }
  }, 60_000)

  it('queues /compact during a turn, cancels it on Escape, and sends it once the agent is idle', async () => {
    const terminal = await mountTerminal()
    const dock = 'queued: /compact'
    const sent: string[] = []
    const command = terminal.remote.command.bind(terminal.remote)
    terminal.remote.command = async (sessionId, line, attachments) => {
      if (line === '/compact') sent.push(line)
      return await command(sessionId, line, attachments)
    }
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      terminal.input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
      await expectTurnAcceptsKeys(terminal.screen)
      // The replayed turn ends on its own schedule; hold the state the keys are pressed in.
      const sessionId = terminal.sessionId as Parameters<TuiRemoteClient['command']>[0]
      const app = terminal.app()
      await expect.poll(() => terminal.screen()).not.toContain('· running')
      app.setRunning(sessionId, true)

      terminal.input.write('/compact\r')
      await expect.poll(() => terminal.screen()).toContain(dock)
      expect(sent).toEqual([])

      // Escape takes back the queued command and leaves the turn alone.
      terminal.input.write(KEY.escape)
      await expect.poll(() => terminal.screen()).toContain('Queued /compact cancelled')
      expect(terminal.screen()).not.toContain(dock)
      expect(terminal.screen()).toContain('· running')

      terminal.input.write('/compact\r')
      await expect.poll(() => terminal.screen()).toContain(dock)
      app.setRunning(sessionId, false)
      await expect.poll(() => sent).toEqual(['/compact'])
      await expect.poll(() => terminal.screen()).not.toContain(dock)
    } finally {
      await terminal.stop()
    }
  }, 60_000)

  it('sends /compact again when the Host refuses it as busy', async () => {
    const terminal = await mountTerminal()
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      const sessionId = terminal.sessionId as Parameters<TuiRemoteClient['command']>[0]
      const command = terminal.remote.command.bind(terminal.remote)
      const refusals: string[] = []
      let calls = 0
      terminal.remote.command = async (id, line, attachments) => {
        if (line !== '/compact') return await command(id, line, attachments)
        calls += 1
        const execution = await command(id, line, attachments)
        if (execution?.result.kind === 'error') refusals.push(execution.result.text)
        return execution
      }
      terminal.input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
      await expectTurnAcceptsKeys(terminal.screen)
      // The terminal takes the agent for idle while the turn still runs, so the real Host refuses.
      terminal.app().setRunning(sessionId, false)
      terminal.input.write('/compact\r')
      await expect.poll(() => refusals.length, { timeout: 10_000 }).toBeGreaterThan(0)
      expect(refusals[0]).toContain('the agent is not idle')
      await expect.poll(() => calls > refusals.length, { timeout: 20_000 }).toBe(true)
      await expect.poll(() => terminal.screen()).not.toContain('queued: /compact')
    } finally {
      await terminal.stop()
    }
  }, 60_000)

  it('folds a large paste, notifies when an unfocused turn ends, and forks on Esc Esc Enter', async () => {
    const terminal = await mountTerminal()
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      // A bracketed paste over the threshold shows as a placeholder, not as its text.
      const pasted = `Reply with a one-sentence description of event sourcing, then stop. ${'x'.repeat(1100)}`
      terminal.input.write(`\u001b[200~${pasted}\u001b[201~`)
      await expect.poll(() => terminal.screen()).toContain(`[Pasted Content ${String(pasted.length)} chars]`)
      expect(terminal.screen()).not.toContain('xxxxxxxxxx')
      // The operator looks away; the turn's end then posts a notification (BEL without OSC 9).
      terminal.input.write('\u001b[O')
      terminal.input.write(KEY.enter)
      await expectTurnAcceptsKeys(terminal.screen)
      // The title spins while the turn runs, and the full paste reached the transcript.
      await expect.poll(() => terminal.written()).toMatch(/\u001b\]0;[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /u)
      await expect.poll(() => terminal.screen(), { timeout: 30_000 }).toContain('· idle')
      expect(terminal.written()).toContain('\u0007')
      expect(terminal.app().screenLines().join('\n')).toContain('xxxxxxxxxx')

      // Esc arms the backtrack, a second Esc selects the latest message, Enter forks before it.
      terminal.input.write('\u001b[I')
      terminal.input.write(KEY.escape)
      await expect.poll(() => terminal.screen()).toContain('Esc again to edit a previous message')
      terminal.input.write(KEY.escape)
      await expect.poll(() => terminal.screen()).toContain('Enter edit from here')
      terminal.input.write(KEY.enter)
      await expect.poll(() => terminal.screen()).toContain('Forked before the selected message')
      // The fork starts before the message, so the composer holds it again and the
      // transcript no longer shows the earlier turn's reply.
      // The fork holds nothing of the selected message: no reply, and no carried-over queue row.
      await expect.poll(() => terminal.screen()).toContain('Type a message or /help')
      expect(terminal.screen()).not.toContain('queued:')
      expect(terminal.screen()).toContain('❯ Reply with a one-sentence description')
    } finally {
      await terminal.stop()
    }
  }, 90_000)

  it('interrupts and sends on Ctrl+Enter', async () => {
    await expectSentDraftBreaksOut(KEY.ctrlEnter)
  }, 60_000)

  it('answers a question with number keys, Enter on the highlighted row, and typed text', async () => {
    const terminal = await mountTerminal(false)
    try {
      await expect.poll(() => terminal.screen()).toContain('deepseek-v4-flash')
      const options = [{ label: 'Red' }, { label: 'Blue' }]
      const byNumber = terminal.app().requestQuestion({ questions: [{ id: 'q', question: 'Which color?', options }] })
      await expect.poll(() => terminal.screen()).toContain('Type something.')
      terminal.input.write('2')
      expect(await byNumber).toEqual({ answers: [{ id: 'q', selected: ['Blue'] }] })

      const byEnter = terminal.app().requestQuestion({ questions: [{ id: 'q', question: 'Which color?', options }] })
      await expect.poll(() => terminal.screen()).toContain('Type something.')
      terminal.input.write('\u001b[B')
      terminal.input.write(KEY.enter)
      expect(await byEnter).toEqual({ answers: [{ id: 'q', selected: ['Blue'] }] })

      const typed = terminal.app().requestQuestion({ questions: [{ id: 'q', question: 'Which color?', options }] })
      await expect.poll(() => terminal.screen()).toContain('Type something.')
      terminal.input.write('3')
      terminal.input.write('green')
      await expect.poll(() => terminal.screen()).toContain('3. green')
      // Esc while typing returns to the options instead of cancelling.
      terminal.input.write(KEY.escape)
      await expect.poll(() => terminal.screen()).toContain('Enter to select')
      terminal.input.write(KEY.enter)
      terminal.input.write('!')
      terminal.input.write(KEY.enter)
      expect(await typed).toEqual({ answers: [{ id: 'q', selected: [], custom: 'green!' }] })
    } finally {
      await terminal.stop()
    }
  }, 60_000)
})

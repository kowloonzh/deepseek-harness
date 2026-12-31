/** Full terminal send/reply lifecycle through the keyless Web replay host. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { TuiApp } from '../src/app.ts'
import { normalizeEntryUrl } from '../src/host.ts'
import { loopTitle, selfPacedRunText } from '../src/loop.ts'
import { LOOP_ENTRY, SWARM_ENTRY, entryBlock } from '../src/suggest.ts'
import { TuiRemoteClient } from '../src/remote.ts'
import { EmulatedTerminal } from './terminal.ts'

/**
 * Text the composer currently holds for `app`, or '' when it is not painted yet.
 * @param app - running terminal app, or undefined before it is created.
 * @returns the composer row's content after its prompt marker.
 */
/**
 * The draft text alone: the composer row's content without its right border and padding.
 * @param app - running terminal app, or undefined before it is created.
 * @returns the trimmed draft the composer shows.
 */
function draftText(app: TuiApp | undefined): string {
  return composerDraft(app).replace(/\s*│\s*$/u, '').trimEnd()
}

function composerDraft(app: TuiApp | undefined): string {
  // Only the composer is drawn as a boxed row, so the left border selects it;
  // the suggestion list also contains '❯ ' and would match a looser search.
  const row = (app?.screenLines() ?? []).find(line => line.trimStart().startsWith('│ ❯ '))
  if (row === undefined) return ''
  return row.slice(row.indexOf('❯ ') + 2)
}

describe('terminal prompt lifecycle', () => {
  it('shows the default model, streams a reply, and stays idle when acceptance arrives after completion', async () => {
    const host = await launchWebScaffold({
      replayFixture: resolve(import.meta.dirname, '../../../snapshots/web/live-interactions/session.v3.jsonl'),
      compareReplaySession: false,
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 24
    stdout.columns = 120
    let text = ''
    // Frames are cell diffs, so the reply is asserted on the emulated screen, not the raw bytes.
    const terminal = new EmulatedTerminal(120, 24)
    let painted = Promise.resolve()
    output.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      painted = painted.then(() => terminal.write(chunk))
    })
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
    const catalog = await remote.modelCatalog()
    const settled = host.whenTurnSettled()
    const prompt = remote.prompt.bind(remote)
    remote.prompt = async (...args) => {
      await prompt(...args)
      await settled
    }
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    try {
      await expect.poll(() => text).toContain(catalog.default.model)
      input.write('first')
      input.write('\u001b[13;2u')
      input.write('second')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).toMatch(/first[\s\S]*second/u)
      expect((app?.screenLines() ?? []).join('\n')).not.toContain('You first')
      input.write('\u001b[117;5u')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).not.toContain('second')
      input.write('\u001b[121;5u')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).toContain('second')
      input.write('\u0003')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).not.toContain('first')
      input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n'))
        .toContain('sending queue: Reply with a one-sentence description')
      await settled
      // The status row marks a running turn and drops the marker when the turn settles.
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).not.toContain('· running')
      await painted
      expect(terminal.text()).toContain('Event sourcing')
      expect(terminal.text()).toMatch(/event.sourc/iu)
      expect(text).not.toContain('model: default')
      expect(text).not.toContain('kill/yank')
      // The composer only appears once a frame has been painted, so wait for the
      // box edges and for the accepted prompt to leave the draft before snapshotting.
      // Clearing the draft is a repaint the host acknowledgement schedules, so reading
      // the box as soon as it exists catches the pre-clear frame under load.
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).toContain('╰')
      await expect.poll(() => draftText(app)).toBe('')
      const finalRows = (app?.screenLines() ?? []).join('\n')
        .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').split('\n')
      const top = finalRows.findIndex(row => row.startsWith('╭'))
      const bottom = finalRows.findIndex(row => row.startsWith('╰'))
      expect({ composer: finalRows.slice(top, bottom + 1), model: catalog.default.model }).toMatchSnapshot()

      const directPrompts: string[] = []
      remote.command = async () => undefined
      remote.prompt = async (_sessionId, content) => {
        directPrompts.push(content.filter(part => part.type === 'text').map(part => part.text).join(''))
      }
      input.write('/icai analyze this\r')
      await expect.poll(() => directPrompts).toEqual(['/icai analyze this'])

      input.write('/retry\r')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n'))
        .toContain('No failed turn is eligible')

      remote.prompt = async () => { throw new Error('admission failed') }
      input.write('keep this draft\r')
      await expect.poll(() => (app?.screenLines() ?? []).join('\n')).toContain('admission failed')
      expect((app?.screenLines() ?? []).join('\n')).toContain('keep this draft')
      input.write('\u0003')
    } finally {
      input.write('\u0003/quit\r')
      await running
      expect(text).toContain(`dsh tui --resume ${sessionId}`)
      input.destroy()
      output.destroy()
      terminal.dispose()
      await host.close()
    }
  }, 60_000)

  it('steers with Enter, manages the dock through /queue, and sends unread steers on Escape', async () => {
    const host = await launchWebScaffold({
      replayFixture: resolve(import.meta.dirname, '../../../snapshots/web/live-interactions/session.v3.jsonl'),
      compareReplaySession: false,
      paceMs: 600,
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 24
    stdout.columns = 120
    let text = ''
    output.on('data', (chunk: Buffer) => { text += chunk.toString() })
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
    const settled = host.whenTurnSettled()
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    const frame = (): string => (app?.screenLines() ?? []).join('\n')
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    try {
      await expect.poll(() => text).toContain('deepseek-v4-flash')
      input.write('Reply with a one-sentence description of event sourcing, then stop.\r')
      await expect.poll(frame).toContain('· running')
      // Enter hands the message to the running turn, which restates it as steering.
      input.write('queued follow-up\r')
      await expect.poll(frame).toContain('steer: queued follow-up')
      // Alt+Up recalls that message into the editor instead.
      input.write('\u001b[1;3A')
      await expect.poll(frame).not.toContain('steer: queued follow-up')
      expect(frame()).toContain('queued follow-up')
      input.write('\u0015')
      input.write('queued follow-up\r')
      await expect.poll(frame).toContain('steer: queued follow-up')
      input.write('second steer\r')
      await expect.poll(frame).toContain('steer: second steer')
      // /queue removes a pending message.
      input.write('/queue\r')
      await expect.poll(frame).toContain('Pending messages')
      input.write('\u001b[B')
      input.write('d')
      await expect.poll(frame).not.toContain('steer: second steer')
      // Escape stops the turn and sends the steer it had not read yet as a new turn, instead
      // of leaving it to wait for the next message.
      // The replay's error notice can replace the "sent" notice, so the transcript is the
      // evidence: the steer leaves the dock and opens its own turn after the interrupted one.
      input.write('\u001b')
      await expect.poll(frame).toMatch(/› queued follow-up[\s\S]*script exhausted/u)
      expect(frame()).not.toContain('steer: queued follow-up')
      await remote.cancel(sessionId).catch(() => {})
      await settled
    } finally {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      output.destroy()
      await host.close()
    }
  }, 60_000)

  it('only stops on Escape while the turn compacts, keeping the pending steer', async () => {
    const host = await launchWebScaffold({
      replayFixture: resolve(import.meta.dirname, '../../../snapshots/web/live-interactions/session.v3.jsonl'),
      compareReplaySession: false,
      paceMs: 600,
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 24
    stdout.columns = 120
    output.resume()
    let app: TuiApp | undefined
    const remote = await TuiRemoteClient.connect({
      ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
    }, {
      approval: () => Promise.resolve('rejected'),
      question: () => Promise.resolve({ answers: [] }),
      answers: () => true,
      sessionStatus: (id, running) => { app?.setRunning(id, running) },
      sessionError: (id, message) => { app?.remoteError(id, message) },
    })
    // The replay never fills the context window, so the compaction's start is added to the journal.
    const follow = remote.followSession.bind(remote)
    remote.followSession = async function* (...args) {
      for await (const value of follow(...args)) {
        yield value
        if (value.type === 'event' && value.event.type === 'step/start') {
          yield { ...value, event: { ...value.event, type: 'compaction/start' } }
        }
      }
    }
    const prompts: string[] = []
    const prompt = remote.prompt.bind(remote)
    remote.prompt = async (id, content, mode) => {
      prompts.push(content.map(part => part.type === 'text' ? part.text : '').join(''))
      await prompt(id, content, mode)
    }
    const sessionId = await remote.createSession(host.workspaceCwd)
    const settled = host.whenTurnSettled()
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    const frame = (): string => (app?.screenLines() ?? []).join('\n')
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    try {
      await expect.poll(frame).toContain('deepseek-v4-flash')
      const first = 'Reply with a one-sentence description of event sourcing, then stop.'
      input.write(`${first}\r`)
      await expect.poll(frame).toContain('Compacting context')
      input.write('pending steer\r')
      await expect.poll(frame).toContain('steer: pending steer')
      input.write('\u001b')
      await expect.poll(frame).toContain('Compaction stopped')
      await settled
      await expect.poll(frame).not.toContain('Compacting context')
      expect(frame()).toContain('steer: pending steer')
      expect(prompts).toEqual([first, 'pending steer'])
    } finally {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      output.destroy()
      await host.close()
    }
  }, 60_000)

  it('exports the Session through the Host routes as Markdown and as the log ZIP', async () => {
    // No model calls: the Session is only created and exported.
    const host = await launchWebScaffold({})
    const remote = await TuiRemoteClient.connect({
      ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
    }, {
      approval: () => Promise.resolve('rejected'),
      question: () => Promise.resolve({ answers: [] }),
      answers: () => true,
      sessionStatus: () => {},
      sessionError: () => {},
    })
    try {
      const sessionId = await remote.createSession(host.workspaceCwd)
      const markdown = new TextDecoder().decode(await remote.exportSession(sessionId, 'markdown'))
      expect(markdown.length).toBeGreaterThan(0)
      const zip = await remote.exportSession(sessionId, 'zip')
      // A ZIP starts with the local file header signature `PK\x03\x04`.
      expect([...zip.slice(0, 4)]).toEqual([0x50, 0x4B, 0x03, 0x04])

      // `/export` in the terminal writes the file and prints where it went.
      const dshHome = await mkdtemp(join(tmpdir(), 'dsh-tui-export-'))
      const input = new PassThrough()
      const output = new PassThrough()
      const stdin = input as NodeJS.ReadStream
      const stdout = output as NodeJS.WriteStream
      stdin.setRawMode = () => stdin
      stdout.rows = 24
      stdout.columns = 160
      let app: TuiApp | undefined
      const running = TuiApp.run({
        remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: { DSH_HOME: dshHome, SSH_TTY: '/dev/pts/0' },
        onApp: (value) => { app = value },
      })
      const file = join(dshHome, 'exports', `dsh-${String(sessionId)}.md`)
      try {
        await expect.poll(() => app?.screenLines().length ?? 0).toBeGreaterThan(0)
        input.write('/export\r')
        await expect.poll(() => (app?.screenLines() ?? []).some(line => line.includes(file)), { timeout: 10_000 }).toBe(true)
        // By now the Session is stored, so the transcript also names its log file.
        expect(await readFile(file, 'utf8')).toMatch(/^# Untitled Session\n/u)
        // Up steps back through what was sent, newest first; Down returns to the empty draft.
        input.write('/help\r')
        await expect.poll(() => draftText(app)).toBe('')
        input.write('\u001b[A')
        await expect.poll(() => draftText(app)).toBe('/help')
        input.write('\u001b[A')
        // The composer row also shows the argument syntax after the completed name.
        await expect.poll(() => draftText(app)).toBe('/export [zip|path]')
        input.write('\u001b[B')
        await expect.poll(() => draftText(app)).toBe('/help')
        input.write('\u001b[B')
        await expect.poll(() => draftText(app)).toBe('')

        // Wheel back through the transcript: the gap above the composer shows codex's
        // "back to bottom" control, and a click on it returns to the latest rows.
        const control = (): { readonly row: number; readonly column: number } | undefined => {
          const lines = app?.screenLines() ?? []
          const row = lines.findIndex(line => line.includes('Back to bottom'))
          return row < 0 ? undefined : { row: row + 1, column: (lines[row]?.indexOf('Back') ?? 0) + 1 }
        }
        for (let step = 0; step < 6; step += 1) input.write('\u001b[<64;10;5M')
        await expect.poll(control).toBeDefined()
        const at = control()
        input.write(`\u001b[<0;${String(at?.column)};${String(at?.row)}M\u001b[<0;${String(at?.column)};${String(at?.row)}m`)
        await expect.poll(control).toBeUndefined()

        // Releasing a drag over the transcript copies it through the terminal; Cmd+C copies it
        // again, and without a selection it types nothing.
        const copies: string[] = []
        output.on('data', (chunk: Buffer) => {
          for (const match of chunk.toString('utf8').matchAll(/\u001b\]52;c;([^\u0007]*)\u0007/gu)) {
            copies.push(Buffer.from(match[1] ?? '', 'base64').toString('utf8'))
          }
        })
        const row = (app?.screenLines() ?? []).findIndex((line, index) => index > 3 && /[a-z]{4}/u.test(line))
        const word = /[a-z]{4,}/u.exec(app?.screenLines()[row] ?? '')?.[0] ?? 'no text row'
        const target = row + 1
        input.write(`\u001b[<0;1;${String(target)}M\u001b[<32;200;${String(target)}M\u001b[<0;200;${String(target)}m`)
        await expect.poll(() => copies.length).toBe(1)
        expect(copies[0]).toContain(word)
        input.write('\u001b[99;9u')
        await expect.poll(() => copies.length).toBe(2)
        expect(copies[1]).toBe(copies[0])
        await expect.poll(() => (app?.screenLines() ?? []).some(line => line.includes('Copied'))).toBe(true)
        input.write('\u001b[99;9u')
        expect(draftText(app)).toBe('')
      } finally {
        // Ctrl+U first, so a draft a failed step left behind cannot swallow `/quit`.
        input.write('\u0015/quit\r')
        await running
        input.destroy()
        output.destroy()
        await rm(dshHome, { recursive: true, force: true })
      }
    } finally {
      await remote.close()
      await host.close()
    }
  }, 30_000)

  it('completes Host commands and user-invocable skills after slash, and runs /compact on the Host', async () => {
    const host = await launchWebScaffold({ compareReplaySession: false })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 24
    stdout.columns = 100
    let text = ''
    output.on('data', (chunk: Buffer) => { text += chunk.toString() })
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
    remote.listCommands = async () => [{ name: 'goal', description: 'Set the session goal' }]
    remote.listSkills = async () => [{ name: 'icai', description: 'Research workflow' }]
    const sessionId = await remote.createSession(host.workspaceCwd)
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    const frame = (): string => (app?.screenLines() ?? []).join('\n')
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    try {
      await expect.poll(() => text).toContain('deepseek-v4-flash')
      input.write('/new')
      await expect.poll(frame).toMatch(/❯ \/new +Create a new session/u)
      input.write('\u0015')
      input.write('/resume')
      await expect.poll(frame).toMatch(/❯ \/resume +Choose a recent session/u)
      // The composer row shows the argument syntax after the name until an argument is typed.
      await expect.poll(frame).toMatch(/│ ❯ \/resume \[session ID or search term\]/u)
      input.write(' x')
      await expect.poll(frame).not.toContain('[session ID or search term]')
      input.write('\u0015')
      input.write('/')
      await expect.poll(frame).toMatch(/\/help +Show commands/u)
      input.write('\u0015')
      input.write('/ic')
      await expect.poll(frame).toMatch(/❯ \/icai +Research workflow \[skill\]/u)
      input.write('\t')
      // Assert the composer row itself: the suggestion list also contains "/icai",
      // so a whole-frame containment check passes even when Tab completes nothing.
      await expect.poll(() => draftText(app)).toBe('/icai')
      input.write('\u0015')
      // A `/` typed in front of a written draft opens the menu too, and the command name it
      // completes stays apart from the text after it.
      input.write('write a report\u0001/ic')
      await expect.poll(frame).toMatch(/\/icai +Research workflow \[skill\]/u)
      input.write('\t')
      await expect.poll(() => draftText(app)).toBe('/icai write a report')
      input.write('\u0015\u000b')
      // /compact is the Host's command, not a terminal builtin: it reaches the Host's
      // compaction, which reports on a Session with nothing to compact yet.
      input.write('/compact\r')
      await expect.poll(frame).toContain('No compactable history yet.')
      // Shown once, from the Host's command/done log event.
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(frame().split('No compactable history yet.').length - 1).toBe(1)
      input.write('\u0003')
    } finally {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      output.destroy()
      await host.close()
    }
  }, 30_000)

  it('offers the Host\'s guess at the next message after a turn, and Right takes it', async () => {
    const host = await launchWebScaffold({ compareReplaySession: false })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 24
    stdout.columns = 100
    let text = ''
    output.on('data', (chunk: Buffer) => { text += chunk.toString() })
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
    const lines: string[] = []
    remote.listCommands = async () => [
      { name: 'goal', description: 'Set the session goal' },
      { name: 'tui-next-prompt', description: 'internal' },
    ]
    remote.command = async (_id, line) => {
      // Loop task writes on open are not suggestion requests; an unknown command sends them over the Remote.
      if (line.startsWith('/tui-loop ')) return undefined
      lines.push(line)
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'sort them by count' } } as never
    }
    const sessionId = await remote.createSession(host.workspaceCwd)
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    const frame = (): string => (app?.screenLines() ?? []).join('\n')
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    try {
      await expect.poll(() => text).toContain('deepseek-v4-flash')
      input.write('/')
      await expect.poll(frame).toMatch(/\/help +Show commands/u)
      input.write('\u0015')
      input.write('/go')
      await expect.poll(frame).toMatch(/\/goal +Set the session goal/u)
      input.write('\u0015')
      input.write('/tui')
      await expect.poll(() => draftText(app)).toBe('/tui')
      expect(frame()).not.toContain('tui-next-prompt')
      input.write('\u0015')
      app?.setRunning(sessionId, true)
      await expect.poll(frame).toContain('Working')
      app?.setRunning(sessionId, false)
      await expect.poll(frame).toContain('❯ sort them by count')
      expect(lines).toEqual(['/tui-next-prompt'])
      input.write('\u001b[C')
      await expect.poll(() => draftText(app)).toBe('sort them by count')
      input.write('\u0015')
      await expect.poll(() => draftText(app)).toBe('')
      expect(frame()).not.toContain('sort them by count')
    } finally {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      output.destroy()
      await host.close()
    }
  }, 30_000)

  it.each([
    ['the tui-loop command', true],
    ['the Remote fallback', false],
  ])('starts, lists, pauses, resumes, and stops loops, pauses them on exit, and resumes them on reopen, through %s', async (_label, plugin) => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-loop-'))
    const overlay = join(directory, 'loop.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/loop.ts'), LOOP_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, ...(plugin ? { extraOverlayPath: overlay } : {}) })
    const input = new PassThrough()
    const output = new PassThrough()
    const stdin = input as NodeJS.ReadStream
    const stdout = output as NodeJS.WriteStream
    stdin.setRawMode = () => stdin
    stdout.rows = 30
    stdout.columns = 140
    let text = ''
    output.on('data', (chunk: Buffer) => { text += chunk.toString() })
    let app: TuiApp | undefined
    const connect = async (): Promise<TuiRemoteClient> => TuiRemoteClient.connect({
      ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
    }, {
      approval: request => app?.requestApproval(request) ?? Promise.resolve('rejected'),
      question: request => app?.requestQuestion(request) ?? Promise.resolve({ answers: [] }),
      answers: () => true,
      sessionStatus: (id, running) => { app?.setRunning(id, running) },
      sessionError: (id, message) => { app?.remoteError(id, message) },
    })
    const remote = await connect()
    const observer = await connect()
    const prompts: string[] = []
    remote.prompt = async (_sessionId, content) => {
      prompts.push(content.filter(part => part.type === 'text').map(part => part.text).join(''))
    }
    const sessionId = await remote.createSession(host.workspaceCwd)
    const sessionTasks = async () => (await observer.scheduleCatalog())
      .filter(entry => entry.target.kind === 'session' && entry.target.sessionId === sessionId)
    const loopTitles = async (): Promise<string[]> => (await sessionTasks())
      .filter(entry => entry.status === 'active')
      .map(entry => entry.title)
    const statuses = async (): Promise<string[]> => (await sessionTasks()).map(entry => `${entry.title}: ${entry.status}`).sort()
    const running = TuiApp.run({
      remote, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
      onApp: (value) => { app = value },
    })
    const frame = (): string => (app?.screenLines() ?? []).join('\n')
      .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    try {
      await expect.poll(() => text).toContain('deepseek-v4-flash')
      input.write('/loop 5m check the build\r')
      await expect.poll(frame).toContain('Loop started: every 5m')
      expect(prompts).toEqual(['check the build'])
      expect(await loopTitles()).toEqual(['/loop · every 5m · check the build'])

      input.write('/loop\r')
      await expect.poll(frame).toContain('1. [loop] every 5m · check the build  (next run in 5m)')

      input.write('/loop resume\r')
      await expect.poll(frame).toContain('No paused loop to resume')
      input.write('/loop pause 1\r')
      await expect.poll(frame).toContain('Paused 1 loop until /loop resume.')
      expect(await statuses()).toEqual(['/loop · every 5m · check the build: paused'])
      expect(frame().includes('no current tui-loop plugin')).toBe(!plugin)
      input.write('/loop pause\r')
      await expect.poll(frame).toContain('No running loop to pause')
      input.write('/loop resume 1\r')
      await expect.poll(frame).toContain('Resumed 1 loop')
      expect(await statuses()).toEqual(['/loop · every 5m · check the build: active'])

      input.write('/loop stop 2\r')
      await expect.poll(frame).toContain('No loop 2: this session has 1')
      input.write('/loop stop\r')
      await expect.poll(frame).toContain('Stopped 1 loop')
      expect(await loopTitles()).toEqual([])

      input.write('/loop watch the deploy\r')
      await expect.poll(() => prompts).toHaveLength(2)
      expect(prompts[1]).toMatch(/^watch the deploy\n\n\(This prompt runs in a \/loop with no fixed interval\..*loop_wakeup/su)

      input.write('/loop check CI every 2 hours\r')
      await expect.poll(loopTitles).toEqual(['/loop · every 2h · check CI'])

      // A task the model created and a loop it retitled are both listed with the pace their timing has.
      const [fixed] = (await observer.scheduleCatalog()).filter(entry => entry.title === '/loop · every 2h · check CI')
      if (fixed === undefined) throw new Error('fixed loop task missing')
      await observer['context'].remote.schedule.edit({ id: fixed.id, action: 'update', patch: { title: 'CI watch' } })
      const now = Date.now()
      await observer.createSchedule({
        title: 'Scan mentions',
        prompt: 'scan',
        timing: { kind: 'rrule', rrule: `DTSTART:${new Date(now + 60_000).toISOString().replaceAll(/[-:]|\.\d+/gu, '')}\nRRULE:FREQ=MINUTELY;INTERVAL=5` },
        target: { kind: 'session', sessionId },
      })
      input.write('/loop\r')
      // Listed in creation order: the loop runs later than the new task but keeps number 1.
      await expect.poll(frame).toContain('2. [schedule] every 5m · Scan mentions')
      expect(frame()).toContain('1. [loop] every 2h · CI watch')

      // Only the Host plugin can tell a loop the user paused from one paused on exit.
      input.write('/loop 10m hold me\r')
      await expect.poll(frame).toContain('Loop started: every 10m')
      input.write('/loop pause 3\r')
      await expect.poll(frame).toContain('Paused 1 loop until /loop resume.')

      // /rename stores a user-owned title on the Host and shows it in the header at once.
      input.write('/rename\r')
      await expect.poll(frame).toContain('Usage: /rename <name>')
      input.write('/rename  Build watch \r')
      await expect.poll(frame).toContain('Session renamed: Build watch')
      expect(frame().split('\n')[0]).toContain('Build watch')
      const listed = await observer.listSessions()
      expect(JSON.stringify(listed.find(item => item.sessionId === sessionId))).toContain('Build watch')

      // /resume with a term lists the matching Sessions; with an id it opens that Session.
      input.write('/resume bld wtch\r')
      await expect.poll(frame).toContain('Sessions matching "bld wtch"')
      expect(frame()).toMatch(/❯ Build watch/u)
      input.write('\u001b')
      await expect.poll(frame).not.toContain('Sessions matching')
      input.write('/resume no-such-session-title\r')
      await expect.poll(frame).toContain('No sessions match "no-such-session-title"')
      input.write(`/resume ${String(sessionId)}\r`)
      // Opening reloads the Session's transcript from the Host, which drops the local notices.
      await expect.poll(frame).not.toContain('No sessions match')
      expect(frame()).not.toContain('Sessions matching')
    } finally {
      input.write('\u0003/quit\r')
      await running
    }
    try {
      // Exit pauses the loop this terminal started, retitled or not, and leaves the model's task running.
      await expect.poll(statuses).toEqual(['/loop · every 10m · hold me: paused', 'CI watch: paused', 'Scan mentions: active'])

      // Reopening the Session resumes it; a loop past its 7-day end is deleted instead.
      const expired = await observer.createSchedule({
        title: loopTitle('self-paced', 'old watch'),
        prompt: selfPacedRunText('old watch', Date.now() - 1000),
        timing: { kind: 'after', after_seconds: 600 },
        target: { kind: 'session', sessionId },
      })
      await observer.setScheduleActive(expired.id, false)
      const reopenInput = new PassThrough()
      const reopenOutput = new PassThrough()
      const reopenStdin = reopenInput as NodeJS.ReadStream
      const reopenStdout = reopenOutput as NodeJS.WriteStream
      reopenStdin.setRawMode = () => reopenStdin
      reopenStdout.rows = 30
      reopenStdout.columns = 140
      let reopened: TuiApp | undefined
      const again = await connect()
      const rerun = TuiApp.run({
        remote: again, hostClose: async () => {}, resume: sessionId, stdin: reopenStdin, stdout: reopenStdout, env: {},
        onApp: (value) => { reopened = value },
      })
      try {
        await expect.poll(() => (reopened?.screenLines() ?? []).join('\n')).toContain(plugin ? '1 loop stays paused in this session' : '2 loops run in this session again')
        await expect.poll(statuses).toEqual([
          `/loop · every 10m · hold me: ${plugin ? 'paused' : 'active'}`, 'CI watch: active', 'Scan mentions: active',
        ])
      } finally {
        reopenInput.write('\u0003/quit\r')
        await rerun
        reopenInput.destroy()
        reopenOutput.destroy()
        await again.close()
      }
    } finally {
      await observer.close()
      input.destroy()
      output.destroy()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('turns swarm mode on with a task, keeps it on, shows the board, and turns it off', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-swarm-'))
    const overlay = join(directory, 'swarm.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/swarm.ts'), SWARM_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    const connect = () => TuiRemoteClient.connect({
      ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
    }, {
      approval: () => Promise.resolve('rejected'),
      question: () => Promise.resolve({ answers: [] }),
      answers: () => true,
      sessionStatus: () => {},
      sessionError: () => {},
    })
    const remote = await connect()
    const prompts: string[] = []
    remote.prompt = async (_sessionId, content) => {
      prompts.push(content.filter(part => part.type === 'text').map(part => part.text).join(''))
    }
    const sessionId = await remote.createSession(host.workspaceCwd)
    const open = (client: TuiRemoteClient) => {
      const input = new PassThrough()
      const output = new PassThrough()
      const stdin = input as NodeJS.ReadStream
      const stdout = output as NodeJS.WriteStream
      stdin.setRawMode = () => stdin
      stdout.rows = 30
      stdout.columns = 140
      let app: TuiApp | undefined
      const running = TuiApp.run({
        remote: client, hostClose: async () => {}, resume: sessionId, stdin, stdout, env: {},
        onApp: (value) => { app = value },
      })
      const frame = (): string => (app?.screenLines() ?? []).join('\n').replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
      return { input, running, frame }
    }
    const { input, running, frame } = open(remote)
    try {
      await expect.poll(frame).toContain('deepseek-v4-flash')
      expect(frame()).not.toContain('· swarm ·')
      input.write('/swarm split the parser work\r')
      await expect.poll(() => prompts).toEqual(['split the parser work'])
      await expect.poll(frame).toContain('· swarm ·')
      input.write('/swarm board\r')
      await expect.poll(frame).toContain('Swarm on · 0/')
      expect(frame()).toContain('Tasks: none yet')
      expect(frame()).not.toContain('"members"')
      // The board is a panel, as /status is: Esc closes it and leaves nothing in the transcript.
      expect(frame()).toContain('Esc close')
      input.write('\u001b')
      await expect.poll(frame).not.toContain('Swarm on · 0/')
      input.write('/swarm off\r')
      await expect.poll(frame).toContain('Swarm mode is off.')
      await expect.poll(frame).not.toContain('· swarm ·')
      input.write('/swarm\r')
      await expect.poll(frame).toContain('Swarm mode is on for this session')
      await expect.poll(frame).toContain('· swarm ·')
      expect(prompts).toHaveLength(1)

      // Opening the Session again asks the Host once for subagents that a Host stop cut off.
      input.write('\u0003/quit\r')
      await running
      const asked: string[] = []
      const next = await connect()
      const command = next.command.bind(next)
      next.command = async (id, line, attachments) => {
        if (line !== '/tui-swarm recover') return await command(id, line, attachments)
        asked.push(line)
        const execution = await command(id, line, attachments)
        expect(execution?.result).toEqual({ kind: 'success', text: '{"interrupted":[]}' })
        return execution === undefined ? undefined : { ...execution, result: { kind: 'success', text: '{"interrupted":["api","docs"]}' } }
      }
      const reopened = open(next)
      try {
        await expect.poll(reopened.frame).toContain('A Host stop interrupted these subagents: api, docs.')
        expect(asked).toHaveLength(1)
      } finally {
        reopened.input.write('\u0003/quit\r')
        await reopened.running
        reopened.input.destroy()
      }
    } finally {
      input.write('\u0003/quit\r')
      await running
      input.destroy()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)
})

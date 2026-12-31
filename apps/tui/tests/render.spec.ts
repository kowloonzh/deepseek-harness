/** Width-aware deterministic terminal rendering. */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import {
  bottomPaneLimit,
  headerRows,
  cacheHitPercent,
  LATEST,
  moveCursorByRow,
  renderMarkdownLines,
  renderView,
  selectedText,
  sessionAge,
  sessionOverlayLines,
  TerminalRenderer,
  type RenderViewOptions,
  type TranscriptPosition,
  wrapText,
} from '../src/render.ts'
import { commitQuestionAnswer, createQuestionPrompt } from '../src/app.ts'
import { guessLanguage } from '../src/highlight.ts'
import { EmulatedTerminal } from './terminal.ts'
import { initialTranscript } from '../src/transcript.ts'
import type { SlashSuggestion } from '../src/ui.ts'

/**
 * The position `rows` back from the latest rows of a frame rendered with `options`.
 * @param options - the frame to scroll.
 * @param rows - how far back.
 * @returns a reading position.
 */
function scrolledBack(options: Omit<RenderViewOptions, 'scroll'>, rows: number): TranscriptPosition {
  return new TerminalRenderer().render({ ...options, scroll: LATEST }).scrollBy(-rows)
}

const suggest = (count: number): SlashSuggestion[] =>
  Array.from({ length: count }, (_, i) => ({ name: `cmd${i}`, description: 'd', source: 'command' }))

describe('terminal rendering', () => {
  it('colors fenced code by its language and leaves unknown labels plain', () => {
    const lines = renderMarkdownLines('```ts\nconst a = "x" // note\n```\n\n```brainfuck\nconst b\n```', 60)
    const code = lines.find(line => stripAnsi(line).includes('const a')) ?? ''
    expect(stripAnsi(code)).toBe('  const a = "x" // note')
    expect(code).toContain('\u001b[35mconst')
    expect(code).toContain('\u001b[32m"x"')
    expect(code).toContain('\u001b[2m// note')
    const plain = lines.find(line => stripAnsi(line).includes('const b')) ?? ''
    expect(plain).toBe('  const b')
  })

  it('guesses an unlabeled fence, else colors it cautiously', () => {
    expect(guessLanguage('package main\n\nfunc main() {}')).toBe('go')
    expect(guessLanguage('def f(x):\n    return x')).toBe('python')
    expect(guessLanguage('{"a": [1, true]}')).toBe('json')
    expect(guessLanguage('git status\nnpm test')).toBe('bash')
    expect(guessLanguage('import { a } from "b"\nconst c = a()')).toBe('typescript')
    expect(guessLanguage('SELECT id FROM users WHERE id = 1')).toBe('sql')
    expect(guessLanguage('name: dsh\nitems:\n  - one')).toBe('yaml')
    expect(guessLanguage('just some words')).toBeUndefined()
    const go = renderMarkdownLines('```\npackage main\n```', 40).join('\n')
    expect(go).toContain('\u001b[35mpackage')
    // Output and prose: an apostrophe, a mid-word `#`, or an open `/*` recolor nothing after it.
    const prose = renderMarkdownLines("```\ndon't stop at issue#12 in /usr/* please\n```", 60)
    const row = prose.find(line => stripAnsi(line).includes('please')) ?? ''
    expect(row).toBe("  don't stop at issue#12 in /usr/* please")
  })

  it('separates a finished turn that used tools with a Worked for row, and keeps tools off the status row', () => {
    const state = initialTranscript()
    state.running = true
    state.items = [
      { id: 'u', kind: 'user', text: 'go' },
      { id: 't', kind: 'tool', title: 'bash', text: '', toolArguments: '{"command":"sleep 9"}', toolStatus: 'running' },
      { id: 'turn', kind: 'turn', text: '', startedAt: 0 },
    ]
    const options = { rows: 20, columns: 50, input: '', cursor: 0, overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined } as const
    const running = stripAnsi(renderView({ ...options, state }).text)
    expect(running).not.toContain('Worked for')
    expect(running).not.toContain('bash running')
    state.running = false
    state.items = [
      ...state.items.slice(0, 2).map(item => ({ ...item, toolStatus: 'ok' as const, toolOutput: '' })),
      { id: 'turn', kind: 'turn', text: '', startedAt: 0, elapsedMs: 65_400 },
      { id: 'a', kind: 'assistant', text: 'done' },
    ]
    const rows = stripAnsi(renderView({ ...options, state }).text).split('\n')
    const separator = rows.findIndex(row => row.startsWith('─ Worked for 1m 05s ─'))
    expect(separator).toBeGreaterThan(rows.findIndex(row => row.startsWith('• Ran sleep 9')))
    expect(rows[separator]).toMatch(/^─ Worked for 1m 05s ─{20,}$/u)
    expect(rows.findIndex(row => row.startsWith('• done'))).toBeGreaterThan(separator)
  })

  it('hangs no empty row under a call that has printed nothing', () => {
    const state = initialTranscript()
    state.running = true
    const call = { id: 't', kind: 'tool', title: 'job_output', text: '', toolArguments: '{"job_id":"bash-1","wait":true}', toolStatus: 'running' } as const
    state.items = [{ id: 'u', kind: 'user', text: 'go' }, call]
    const options = { rows: 20, columns: 60, input: '', cursor: 0, overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined } as const
    const rowsOf = (): string[] => stripAnsi(renderView({ ...options, state }).text).split('\n')
    const running = rowsOf()
    const title = running.findIndex(row => row.startsWith('• Calling job_output'))
    expect(title).toBeGreaterThanOrEqual(0)
    expect(running.some(row => row.trim() === '└')).toBe(false)
    state.items = [state.items[0] ?? call, { ...call, toolStatus: 'ok', toolOutput: '\n\n  done\n' }]
    const finished = rowsOf()
    expect(finished[finished.findIndex(row => row.startsWith('• Called job_output')) + 1]).toBe('  └   done')
    state.items = [state.items[0] ?? call, { ...call, toolStatus: 'ok', toolOutput: '\n' }]
    expect(rowsOf().some(row => row === '  └ (no output)')).toBe(true)
  })

  it('wraps CJK text by terminal cells', () => {
    expect(wrapText('中文abc', 5)).toEqual(['中文a', 'bc'])
  })

  it('distinguishes roles with codex gutters and no role labels', () => {
    const state = initialTranscript()
    state.items = [
      { id: 'u', kind: 'user', text: 'hello' },
      { id: 'a', kind: 'assistant', text: 'reply' },
    ]
    const raw = renderView({
      rows: 20, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text
    const rendered = stripAnsi(raw)
    expect(rendered).toContain('hello')
    expect(rendered).toContain('reply')
    expect(raw).toContain('\u001b[97m\u001b[48;5;238m\u001b[36m›\u001b[97m\u001b[48;5;238m hello')
    expect(rendered).not.toContain('❯ hello')
    expect(rendered).not.toContain('● reply')
    expect(rendered).not.toContain('You hello')
    expect(rendered).not.toContain('DSH reply')
    // codex's gutters start at the edge: `›` for the prompt, a dim `•` for each other cell.
    expect(rendered.split('\n').find(line => line.includes('hello'))).toMatch(/^› hello/u)
    expect(rendered.split('\n').find(line => line.includes('reply'))).toMatch(/^• reply/u)
  })

  it('renders the composer, status, and approval choices', () => {
    const state = initialTranscript()
    state.items.push({ id: 'u', kind: 'user', text: 'hello' })
    const frame = renderView({
      rows: 20,
      columns: 80,
      state,
      input: 'next',
      cursor: 4,
      overlay: {
        kind: 'approval',
        request: { toolName: 'bash', reason: 'write outside workspace' },
        resolve: () => {},
      },
      expandedTools: false,
      scroll: LATEST,
      notice: undefined,
    })
    expect(frame.text).toContain('Approval required')
    expect(frame.text).toContain('allow once')
    expect(frame.text).toContain('next')
    expect(frame.cursorRow).toBeGreaterThan(0)
    expect(frame.cursorColumn).toBe(9)
  })

  it('draws a distinct growing composer with the status line underneath', () => {
    const state = initialTranscript()
    const frame = renderView({
      rows: 24,
      columns: 80,
      state,
      input: 'next line\nwith more context',
      cursor: 26,
      images: [{
        kind: 'image',
        mediaType: 'image/png',
        data: 'AAAA',
        bytes: 3,
        name: 'shot.png',
      }],
      overlay: undefined,
      expandedTools: false,
      scroll: LATEST,
      notice: undefined,
    })
    const lines = stripAnsi(frame.text).split('\n')
    const top = lines.findIndex(line => line.startsWith('╭─'))
    const bottom = lines.findIndex(line => line.startsWith('╰─'))
    expect(top).toBeGreaterThan(0)
    expect(bottom - top).toBeGreaterThanOrEqual(4)
    // The run state is on the title row only; the status row still owns the last line.
    expect(lines[0]).toContain('idle')
    expect(lines.at(-1)).toContain('~')
    expect(lines.at(-1)).not.toContain('idle')
    expect(lines[top + 1]).toContain('[Image #1] shot.png')
    expect(lines[top + 2]).toContain('next line')
    expect(frame.cursorRow).toBe(top + 4)
    expect(frame.text).not.toContain('Message')
    expect(frame.text).not.toContain('kill/yank')
  })

  it('shows the swarm board in a panel that scrolls and names its keys', () => {
    const state = initialTranscript()
    const text = ['Swarm on · 1/4 subagents running', '', ...Array.from({ length: 40 }, (_, index) => `#${String(index + 1)} task`)].join('\n')
    const view = (offset: number) => stripAnsi(renderView({
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: { kind: 'swarm', text, offset }, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    const top = view(0)
    expect(top).toContain('Swarm on · 1/4 subagents running')
    expect(top).toContain('Esc close')
    expect(top).not.toContain('#40 task')
    const end = view(100)
    expect(end).toContain('#40 task')
    expect(end).not.toContain('Swarm on · 1/4')
    expect(end).toContain('Esc close')
  })

  it('draws a leading ! as the composer prompt mark, as codex marks a shell line', () => {
    const state = initialTranscript()
    const composerRow = (input: string) => {
      const frame = renderView({
        rows: 24, columns: 80, state, input, cursor: Array.from(input).length,
        overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
      })
      const lines = frame.text.split(/\r?\n/u)
      return lines[lines.findIndex(line => stripAnsi(line).startsWith('╭')) + 1] ?? ''
    }
    const shell = composerRow('!git status')
    expect(stripAnsi(shell)).toMatch(/^│ ! git status +│$/u)
    expect(shell).toContain('\u001b[91m\u001b[1m!')
    expect(stripAnsi(composerRow('!'))).toMatch(/^│ ! +│$/u)
    expect(stripAnsi(composerRow('say !hi'))).toMatch(/^│ ❯ say !hi +│$/u)
  })

  it('starts with one inner composer row and grows for multiline input', () => {
    const state = initialTranscript()
    const render = (input: string, cursor: number) => {
      const frame = renderView({
        rows: 24, columns: 80, state, input, cursor,
        overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
      })
      const lines = stripAnsi(frame.text).split('\n')
      const top = lines.findIndex(line => line.startsWith('╭'))
      const bottom = lines.findIndex(line => line.startsWith('╰'))
      return { lines, top, bottom, height: bottom - top }
    }
    const oneLine = render('', 0)
    const twoLines = render('first\nsecond', 12)
    expect(oneLine.height).toBe(2)
    expect(oneLine.lines[oneLine.top - 1]).toBe('')
    // The status row sits directly under the composer, as codex's footer does.
    expect(oneLine.lines[oneLine.bottom + 1]).toBe(oneLine.lines.at(-1))
    expect(oneLine.bottom + 2).toBe(oneLine.lines.length)
    expect(twoLines.height).toBe(3)
  })

  it('renders queue and submission rows above the composer with model context and permission', () => {
    const state = initialTranscript()
    state.model = { provider: 'p', model: 'model-x', reasoningEffort: 'high' }
    state.context = { pressureTokens: 400, projectedTokens: 500, contextWindow: 1000 }
    state.permission = 'workspace-write'
    // Cache share is the reading this row keeps; 2 of 10 billed prompt tokens were cached.
    state.tokens = { input: 6, output: 3, cacheRead: 2, cacheWrite: 2 }
    state.queue = [
      { id: 'q1', placement: 'queued', text: 'later', imageCount: 0, fileCount: 0, editable: true },
      { id: 'q2', placement: 'steering', text: 'adjust course', imageCount: 0, fileCount: 0, editable: true },
    ]
    const frame = renderView({
      rows: 24, columns: 120, state, input: '', cursor: 0,
      submission: { mode: 'steer', text: 'current', imageCount: 1 },
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    })
    expect(frame.text).toContain('sending steer: current [1 image]')
    expect(frame.text).toContain('queued: later')
    expect(frame.text).toContain('steer: adjust course')
    // The dock is inset under the indicator: each message behind `↳`, its hint under the text.
    expect(stripAnsi(frame.text).split('\n')).toContain('  ↳ queued: later')
    expect(stripAnsi(frame.text).split('\n')).toContain('    Alt+Up recall · /queue manage')
    const status = stripAnsi(frame.text).split('\n').at(-1) ?? ''
    expect(status).toContain('model-x high · ')
    expect(status).toContain('ctx 50%')
    // The permission mode moved to `/status`; cache share took its place on the row.
    expect(status).not.toContain('workspace-write')
    expect(status).toContain('cache 20%')
    // The dock explains the queued rows only. A draft-level shortcut listed here would read
    // as an action on a queued row, which Alt+Enter cannot perform.
    expect(frame.text).toContain('Alt+Up recall')
    expect(frame.text).not.toContain('Alt+Enter')
  })

  it('keeps a queued /compact visible above a full dock', () => {
    const state = { ...initialTranscript(), running: true }
    state.queue = [1, 2, 3, 4].map(n => ({
      id: `q${String(n)}`, placement: 'queued' as const, text: `message ${String(n)}`, imageCount: 0, fileCount: 0, editable: true,
    }))
    const view = {
      rows: 24, columns: 120, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }
    const row = '  ↳ queued: /compact · runs when the agent is idle · Esc cancels'
    const lines = stripAnsi(renderView({ ...view, compactQueued: true }).text).split('\n')
    expect(lines).toContain(row)
    expect(lines.indexOf(row)).toBeLessThan(lines.indexOf('  ↳ queued: message 1'))
    expect(stripAnsi(renderView(view).text)).not.toContain('/compact')
  })

  it('shows whole-Session turns and steps on the status row, and drops them first when narrow', () => {
    const state = { ...initialTranscript(), cwd: '/work/project' }
    state.stats = { turns: 1, steps: 4, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }
    const view = {
      rows: 24, columns: 120, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }
    const status = (columns: number): string => stripAnsi(renderView({ ...view, columns }).text).split('\n').at(-1) ?? ''
    expect(status(120)).toBe('  /work/project · 1 turn/4 steps')
    // The working directory gives way first, then the counts.
    expect(status(22)).toBe('  1 turn/4 steps')
    state.stats = { ...state.stats, turns: 120, steps: 4800 }
    expect(status(20)).toBe('  ')
  })

  it('draws /status as tabs over live readings', () => {
    const state = { ...initialTranscript(), sessionId: brandString<SessionId>('session-1'), cwd: '/work/project' }
    state.stats = { turns: 2, steps: 8, llmMs: 162_000, toolMs: 45_200, ttftMs: 7_200, ttftSteps: 4, decodeMs: 20_000, decodeTokens: 1_240 }
    state.tokens = { input: 1200, output: 900, cacheRead: 4800, cacheWrite: 0 }
    state.context = { pressureTokens: 14_200, contextWindow: 200_000 }
    const panel = (tab: 'status' | 'stats' | 'context'): string => stripAnsi(renderView({
      rows: 30, columns: 100, state, input: '', cursor: 0,
      overlay: { kind: 'status', tab }, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(panel('status')).toContain(' Status   Stats   Context ')
    expect(panel('status')).toMatch(/Session +session-1/u)
    expect(panel('status')).toContain('Esc close')
    const stats = panel('stats')
    expect(stats).toMatch(/Turns \/ steps +2 turns · 8 steps/u)
    expect(stats).toMatch(/Steps per turn +4\.0/u)
    expect(stats).toMatch(/Model time +2m42s/u)
    expect(stats).toMatch(/Tool time +45\.2s/u)
    expect(stats).toMatch(/First token avg +1\.8s/u)
    expect(stats).toMatch(/Output speed +62 tok\/s/u)
    expect(stats).toMatch(/Cache hit +80%/u)
    expect(stats).toMatch(/Cache read +4,800/u)
    expect(stats).not.toContain('Cache write')
    expect(panel('context')).toMatch(/Context +7% \(14k\/200k\)/u)
    expect(stripAnsi(renderView({
      rows: 30, columns: 100, state: initialTranscript(), input: '', cursor: 0,
      overlay: { kind: 'status', tab: 'stats' }, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)).toContain('This Host serves no session stats')
  })

  it('groups consecutive tool calls and expands individual details with Ctrl+O', () => {
    const state = initialTranscript()
    state.items = [
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `system-${String(index)}`, kind: 'system' as const, text: `history ${String(index)}`,
      })),
      {
        id: 'tool-0', kind: 'tool', title: 'edit',
        text: 'path: notes.md', detail: 'updated', toolStatus: 'ok',
        toolArguments: '{"path":"notes.md","old_string":"one","new_string":"one\\ntwo"}',
        toolOutput: 'updated',
      },
      {
        id: 'tool-1', kind: 'tool', title: 'bash',
        text: 'command: false',
        detail: 'permission denied\nexit 1',
        toolStatus: 'error',
        toolArguments: '{"command":"false"}',
        toolOutput: 'permission denied\nexit 1',
      },
      {
        id: 'tool-2', kind: 'tool', title: 'read',
        text: 'path: notes.md', detail: 'notes', toolStatus: 'ok',
        toolArguments: '{"path":"notes.md"}', toolOutput: 'notes',
      },
      {
        id: 'tool-3', kind: 'tool', title: 'web_search',
        text: 'query: news', toolStatus: 'running',
        toolArguments: '{"query":"news"}',
      },
      {
        id: 'tool-4', kind: 'tool', title: 'web_fetch',
        text: 'url: https://a.test/one', detail: 'one', toolStatus: 'ok',
        toolArguments: '{"url":"https://a.test/one"}', toolOutput: 'one',
      },
      {
        id: 'tool-5', kind: 'tool', title: 'web_fetch',
        text: 'url: https://b.test/two', detail: 'two', toolStatus: 'error',
        toolArguments: '{"url":"https://b.test/two"}', toolOutput: 'two',
      },
    ]
    const frame = (expandedTools: boolean, back = 0) => {
      const options = {
        rows: 50, columns: 80, state, input: '', cursor: 0,
        overlay: undefined, expandedTools, notice: undefined,
      }
      return stripAnsi(renderView({ ...options, scroll: back === 0 ? LATEST : scrolledBack(options, back) }).text)
    }
    // Collapsed: one codex card per call (reads fold into Explored), a diff or output preview
    // hung under `└`, and never the raw arguments.
    const folded = frame(false)
    expect(folded).toContain('• Edited notes.md (+2 -1)')
    expect(folded).toMatch(/└ -one\n\s+\+one\n\s+\+two/u)
    expect(folded).toMatch(/• Ran false\n\s+└ permission denied\n\s+exit 1/u)
    expect(folded).toMatch(/• Explored\n\s+└ Read notes\.md/u)
    expect(folded).toContain('• Searching news')
    expect(folded).toContain('• Opened https://a.test/one')
    expect(folded).toMatch(/• Opened https:\/\/b\.test\/two\n\s+└ two/u)
    expect(folded).not.toContain('arguments')
    expect(folded).not.toContain('{"')

    // Expanded: the same cards with every call's output, still without raw arguments.
    const expanded = frame(true)
    expect(expanded).toMatch(/└ Read notes\.md\n\s+notes/u)
    expect(expanded).toMatch(/• Opened https:\/\/a\.test\/one\n\s+└ one/u)
    expect(expanded).not.toContain('{"')

    const scrolled = frame(false, 3)
    expect(scrolled).toContain('Searching news')
    expect(scrolled).toContain('↓ Back to bottom · esc')
  })

  it('keeps reasoning out of the conversation and shows its latest line in the status row', () => {
    const state = initialTranscript()
    state.running = true
    state.items = [
      { id: 'u', kind: 'user', text: 'fix it' },
      { id: 'r', kind: 'reasoning', text: '**Reading the renderer**\n\nLooking at wrapText next.\n' },
    ]
    const options = {
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, scroll: LATEST, notice: undefined, runningSince: 1_000, now: 76_000,
    }
    const collapsed = stripAnsi(renderView({ ...options, expandedTools: false }).text)
    expect(collapsed).not.toContain('Reading the renderer')
    expect(collapsed).toMatch(/• Looking at wrapText next\. \(1m 15s • esc to interrupt\)\n╭/u)
    const expanded = stripAnsi(renderView({ ...options, expandedTools: true }).text)
    expect(expanded).toMatch(/• Reading the renderer\n\s*\n?\s*Looking at wrapText next\./u)

    // A new prompt starts a turn that has not reasoned yet.
    state.items = [...state.items, { id: 'u2', kind: 'user', text: 'again' }]
    expect(stripAnsi(renderView({ ...options, expandedTools: false }).text)).toContain('• Working (1m 15s • esc to interrupt)')
    expect(stripAnsi(renderView({ ...options, state: { ...options.state, compacting: true }, expandedTools: false }).text))
      .toContain('• Compacting context (1m 15s • esc to interrupt)')
    state.running = false
    expect(stripAnsi(renderView({ ...options, expandedTools: false }).text)).not.toContain('esc to interrupt')
  })

  it('previews long command output by its head and tail', () => {
    const state = initialTranscript()
    state.items = [{
      id: 't', kind: 'tool', title: 'bash', text: '', toolStatus: 'ok',
      toolArguments: JSON.stringify({ command: 'seq 20' }),
      toolOutput: Array.from({ length: 20 }, (_, i) => `n${String(i + 1)}`).join('\n'),
    }]
    const render = (expandedTools: boolean) => stripAnsi(renderView({
      rows: 40, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools, scroll: LATEST, notice: undefined,
    }).text)
    expect(render(false)).toMatch(/• Ran seq 20\n  └ n1\n    n2\n    … \+16 lines \(Ctrl\+O\)\n    n19\n    n20/u)
    expect(render(true)).toContain('    n10')
    expect(render(true)).not.toContain('… +')
  })

  it('summarizes patches and plans from their arguments', () => {
    const state = initialTranscript()
    const patch = ['*** Begin Patch', '*** Update File: a.ts', '@@', '-old', '+new', '+more', '*** End Patch'].join('\n')
    state.items = [
      { id: 'p', kind: 'tool', title: 'apply_patch', text: '', toolStatus: 'ok', toolArguments: JSON.stringify({ input: patch }), toolOutput: 'ok' },
      {
        id: 'todo', kind: 'tool', title: 'todo_write', text: '', toolStatus: 'ok', toolOutput: 'ok',
        toolArguments: JSON.stringify({ todos: [{ content: 'read', status: 'completed' }, { content: 'fix', status: 'pending' }] }),
      },
    ]
    const rendered = stripAnsi(renderView({
      rows: 30, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(rendered).toMatch(/• Edited a\.ts \(\+2 -1\)\n  └ -old\n    \+new\n    \+more/u)
    expect(rendered).toMatch(/• Updated Plan\n  └ ✔ read\n    □ fix/u)
  })

  it('renders slash command and skill completion above the composer', () => {
    const state = initialTranscript()
    const frame = stripAnsi(renderView({
      rows: 24, columns: 100, state, input: '/i', cursor: 2,
      slashSuggestions: [
        { name: 'icai', description: 'Research workflow', source: 'skill' },
        { name: 'install', description: 'Install something', source: 'command' },
      ],
      slashSuggestionIndex: 0,
      slashLoading: false,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(frame).toMatch(/^ {2}❯ \/icai {4,}Research workflow \[skill\]/mu)
    expect(frame).toMatch(/^ {4}\/install {4,}Install something/mu)
    // Both descriptions start in one column.
    const rows = frame.split('\n')
    const column = (text: string) => rows.find(row => row.includes(text))?.indexOf(text)
    expect(column('Research workflow')).toBe(column('Install something'))
  })

  it('marks the selected slash suggestion with its own color and weight', () => {
    const raw = renderView({
      rows: 24, columns: 100, state: initialTranscript(), input: '/', cursor: 1,
      slashSuggestions: [
        { name: 'model', description: 'Choose the model', source: 'command' },
        { name: 'loop', description: 'Repeat a prompt', source: 'command' },
      ],
      slashSuggestionIndex: 1,
      slashLoading: false,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text
    const styled = (text: string) => new RegExp(`\u001b\\[[0-9;]*m${text.replace('/', '\\/')}`, 'u').test(raw)
    expect(styled('/loop')).toBe(true)
    expect(styled('Repeat a prompt')).toBe(true)
    expect(styled('/model')).toBe(false)
  })

  it('repaints only changed cells for incremental scroll frames', async () => {
    const state = initialTranscript()
    state.items = Array.from({ length: 30 }, (_, index) => ({
      id: `system-${String(index)}`,
      kind: 'system' as const,
      text: `history ${String(index)}`,
    }))
    const renderer = new TerminalRenderer()
    const options = {
      rows: 20,
      columns: 80,
      state,
      input: '',
      cursor: 0,
      overlay: undefined,
      expandedTools: false,
      notice: undefined,
    }
    const first = renderer.render({ ...options, scroll: LATEST })
    const back = first.scrollBy(-3)
    const second = renderer.render({ ...options, scroll: back }, true)
    expect(first.paint).toContain('\u001b[2J')
    expect(second.paint).not.toContain('\u001b[2J')
    expect(second.paint.length).toBeLessThan(first.paint.length)
    // The diff leaves the terminal exactly where a full repaint of the second frame would.
    const incremental = new EmulatedTerminal(80, 20)
    await incremental.write(first.paint + second.paint)
    const full = new EmulatedTerminal(80, 20)
    await full.write(new TerminalRenderer().render({ ...options, scroll: back }).paint)
    expect(incremental.text()).toBe(full.text())
    expect(incremental.text()).toContain('history 26')
  })

  it('highlights and extracts a mouse-selected transcript range', () => {
    const state = initialTranscript()
    state.items = [
      { id: 'u', kind: 'user', text: 'hello world' },
      { id: 'a', kind: 'assistant', text: 'reply text' },
    ]
    const base = {
      rows: 20,
      columns: 40,
      state,
      input: '',
      cursor: 0,
      overlay: undefined,
      expandedTools: false,
      scroll: LATEST,
      notice: undefined,
    }
    const unselected = renderView(base)
    const index = unselected.selectionRegion?.rows.findIndex(row => row.includes('hello world')) ?? -1
    expect(index).toBeGreaterThanOrEqual(0)
    const row = (unselected.selectionRegion?.top ?? 1) + index
    const textRow = unselected.selectionRegion?.rows[index] ?? ''
    const startColumn = Array.from(textRow.slice(0, textRow.indexOf('hello world'))).length + 1
    const selection = {
      anchor: { column: startColumn, row },
      head: { column: startColumn + 'hello world'.length - 1, row },
    }
    const selected = renderView({ ...base, selection })
    expect(selected.text).toContain('\u001b[7mhello world\u001b[27m')
    expect(selectedText(selected.selectionRegion, selection)).toBe('hello world')
    expect(selectedText(selected.selectionRegion, {
      anchor: { column: 1, row },
      head: { column: 40, row },
    })).not.toContain('›')
  })

  it('lets a drag select and copy the rows of an open /status panel', () => {
    const view = {
      rows: 30, columns: 80, state: initialTranscript(), input: '', cursor: 0,
      overlay: { kind: 'status' as const, tab: 'status' as const },
      expandedTools: false, scroll: LATEST, notice: undefined,
    }
    const plain = renderView(view)
    const region = plain.selectionRegion
    const index = region?.rows.findIndex(row => row.includes('Status')) ?? -1
    expect(index).toBeGreaterThanOrEqual(0)
    const row = (region?.top ?? 1) + index
    const selection = { anchor: { column: 1, row }, head: { column: 80, row } }
    const selected = renderView({ ...view, selection })
    expect(selectedText(selected.selectionRegion, selection)).toContain('Status')
    expect(selected.text).toContain('\u001b[7m')
  })

  it('lays a question out as Claude Code does: chips, numbered options, and a free-text row', () => {
    const prompt = createQuestionPrompt({
      questions: [
        { id: 'color', header: 'Color', question: 'Which color?', options: [
          { label: 'Red', description: 'warm' },
          { label: 'Blue', description: 'cool' },
        ] },
        { id: 'size', header: 'Size', question: 'Which size?', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }] },
      ],
    }, () => {}, () => {})
    const view = {
      rows: 30, columns: 80, state: initialTranscript(), input: '', cursor: 0, overlay: prompt,
      expandedTools: false, scroll: LATEST, notice: undefined,
    }
    const screen = renderView(view).text.replaceAll(/\u001b\[[0-9;]*m/gu, '')
    expect(screen).toContain('◉ Color')
    expect(screen).toContain('☐ Size')
    expect(screen).toMatch(/❯ 1\. Red\s*\n\s+warm/u)
    expect(screen).toMatch(/^ {2}2\. Blue\s*\n\s+cool/mu)
    expect(screen).toContain('3. Type something.')
    expect(screen).toContain('Enter to select · ↑/↓ to navigate')
    // Only the highlighted row wears the accent.
    expect(renderView(view).text).toMatch(/\u001b\[38;5;111m\u001b\[1m❯ 1\. Red/u)

    prompt.progress[0]?.selected.add('Blue')
    commitQuestionAnswer(prompt)
    const second = renderView(view).text.replaceAll(/\u001b\[[0-9;]*m/gu, '')
    expect(second).toContain('✔ Color')
    expect(second).toContain('❯ 1. [ ] S')
    expect(second).toContain('Space to toggle · Enter to submit')
  })

  it('renders assistant Markdown without source syntax markers', () => {
    const markdown = [
      '## MR 链接',
      '',
      '这是 **粗体** 和 `code`。',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '| 项 | 值 |',
      '|---|---|',
      '| 状态 | open |',
      '',
      '```go',
      'fmt.Println("ok")',
      '```',
    ].join('\n')
    const raw = renderMarkdownLines(markdown, 60)
    const rendered = stripAnsi(raw.join('\n'))
    expect(rendered).toContain('MR 链接')
    expect(rendered).toContain('粗体')
    expect(rendered).toContain('code')
    expect(rendered).toContain('• 第一项')
    expect(rendered).toMatch(/^ 项 +值$/mu)
    expect(rendered).toMatch(/^ 状态 +open$/mu)
    expect(rendered).not.toContain('│')
    // codex prints the code alone, indented, without the fence's language tag.
    expect(rendered).toMatch(/^  fmt\.Println\("ok"\)$/mu)
    expect(rendered).not.toMatch(/^go$/mu)
    expect(rendered).not.toContain('##')
    expect(rendered).not.toContain('**')
    expect(rendered).not.toContain('`code`')
    expect(rendered).not.toContain('```')
    expect(raw.join('\n')).toContain('\u001b[1m粗体')
  })

  it('wraps Markdown links in terminal hyperlink escape sequences', () => {
    const url = 'https://tracker.example/browse/ABC-123'
    const raw = renderMarkdownLines(`[ABC-123](${url})`, 80).join('\n')

    expect(raw).toContain(`\u001b]8;;${url}\u001b\\\u001b[4;34mABC-123\u001b]8;;\u001b\\`)
    expect(stripAnsi(raw)).toBe('ABC-123')
  })

  it('does not emit terminal hyperlinks for unsupported Markdown URL schemes', () => {
    const raw = renderMarkdownLines('[unsafe](javascript:alert(1))', 80).join('\n')

    expect(raw).not.toContain('\u001b]8;;')
    expect(stripAnsi(raw)).toBe('unsafe')
  })

  it('keeps terminal hyperlinks inside table cells', () => {
    const url = 'https://tracker.example/browse/ABC-123'
    const markdown = ['| 问题 | 状态 |', '| --- | --- |', `| [ABC-123](${url}) | open |`].join('\n')
    const raw = renderMarkdownLines(markdown, 80).join('\n')

    expect(raw).toContain(`\u001b]8;;${url}\u001b\\`)
    expect(stripAnsi(raw)).toContain('ABC-123')
    // The status column stays unlinked, so the target must be closed before it.
    const cellLine = stripAnsi(raw).split('\n').find(line => line.includes('ABC-123')) ?? ''
    expect(cellLine).toContain('open')
  })

  it('wraps a linked table cell in a narrow column and closes the link on every line', () => {
    const url = 'https://tracker.example/browse/ABC-123'
    const markdown = ['| 编号 |', '| --- |', `| [ABC-123 很长的一个标题](${url}) |`].join('\n')
    // One column with a 12-cell budget: the cell wraps rather than being cut short.
    const raw = renderMarkdownLines(markdown, 12)

    expect(raw.join('\n')).not.toContain('…')
    expect(stripAnsi(raw.join('\n'))).toContain('ABC-123')
    expect(stripAnsi(raw.join('\n')).replaceAll(/\s/gu, '')).toContain('很长的一个标题')
    for (const line of raw) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(12)
      expect((line.split('\u001b]8;;').length - 1) % 2).toBe(0)
    }
  })

  it('lays tables out as codex does: rules per column, no bars, and wrapped cells', () => {
    const markdown = [
      '| Issue | 标题 | 经办人 |',
      '| --- | --- | --- |',
      '| #85 | refresh-session 与 logout 并发 http 409 卡死 | alice-smith |',
      '| #86 | Scanner 读取文件缺少结尾换行符校验 | carol-miller |',
    ].join('\n')

    expect(renderMarkdownLines(markdown, 80).map(stripAnsi)).toEqual([
      ' Issue    标题                                            经办人',
      '━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━',
      ' #85      refresh-session 与 logout 并发 http 409 卡死    alice-smith',
      '───────  ──────────────────────────────────────────────  ──────────────',
      ' #86      Scanner 读取文件缺少结尾换行符校验              carol-miller',
    ])
    // Narrower, the title column wraps: CJK breaks anywhere, a Latin word moves down whole.
    expect(renderMarkdownLines(markdown, 50).map(stripAnsi)).toEqual([
      ' Issue    标题                       经办人',
      '━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━',
      ' #85      refresh-session 与         alice-smith',
      '          logout 并发 http 409 卡',
      '          死',
      '───────  ─────────────────────────  ──────────────',
      ' #86      Scanner 读取文件缺少结     carol-miller',
      '          尾换行符校验',
    ])
    const header = renderMarkdownLines(markdown, 80)[0] ?? ''
    expect(header).toContain('\u001b[1m\u001b[33m')
  })

  it('turns a table that cannot fit into header and value records', () => {
    const markdown = [
      '| Issue | 标题 | 经办人 | 标签 |',
      '| --- | --- | --- | --- |',
      '| #85 | refresh-session 与 logout 并发 | alice-smith | bug |',
      '| #86 | Scanner 校验 | carol-miller | bug |',
    ].join('\n')

    expect(renderMarkdownLines(markdown, 30).map(stripAnsi)).toEqual([
      ' Issue   #85',
      ' 标题    refresh-session 与',
      '         logout 并发',
      ' 经办人  alice-smith',
      ' 标签    bug',
      '──────────────────────────────',
      ' Issue   #86',
      ' 标题    Scanner 校验',
      ' 经办人  carol-miller',
      ' 标签    bug',
    ])
  })

  it('shows reasoning depths for the picked route and marks the host default', () => {
    const state = initialTranscript()
    const choice = {
      provider: 'deepseek',
      providerName: 'DeepSeek',
      model: 'deepseek-v4',
      modelName: 'DeepSeek V4',
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'high', name: 'High', description: 'Deep reasoning for hard tasks' },
        { id: 'max', name: 'Max' },
      ],
      defaultEffort: 'high',
    }
    const rendered = stripAnsi(renderView({
      rows: 24, columns: 100, state, input: '', cursor: 0,
      overlay: { kind: 'models', items: [choice], index: 0, stage: 'effort', chosen: choice, effortIndex: 1 },
      expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(rendered).toContain('Reasoning depth')
    expect(rendered).toContain('DeepSeek / DeepSeek V4')
    expect(rendered).toContain('High')
    expect(rendered).toContain('(default)')
    // Only the highlighted row explains itself.
    expect(rendered).toContain('Deep reasoning for hard tasks')
  })

  it('marks routes that offer depths on the model stage', () => {
    const state = initialTranscript()
    const rendered = stripAnsi(renderView({
      rows: 24, columns: 100, state, input: '', cursor: 0,
      overlay: {
        kind: 'models',
        index: 0,
        stage: 'model',
        effortIndex: 0,
        items: [
          { provider: 'deepseek', providerName: 'DeepSeek', model: 'v4', modelName: 'V4', efforts: [{ id: 'off', name: 'Off' }] },
          { provider: 'plain', providerName: 'Plain', model: 'chat', modelName: 'Chat', efforts: [] },
        ],
      },
      expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(rendered).toContain('1 depths')
    expect(rendered).toContain('Plain / Chat')
  })

  it('strips OSC hyperlink parameters from untrusted header text', () => {
    // A model-authored title carrying an OSC 8 link must not leave `]8;;...` visible:
    // those bytes are measured as cells and paint rows over the composer.
    const state = initialTranscript()
    state.title = 'ok\u001b]8;;https://evil.test\u001b\\CLICK\u001b]8;;\u001b\\'
    state.items = [{ id: 'a', kind: 'assistant', text: 'hi' }]
    const rendered = renderView({
      rows: 20, columns: 60, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text
    expect(rendered).not.toContain('\u001b]8;;https')
    expect(stripAnsi(rendered)).not.toContain('8;;')
    expect(stripAnsi(rendered)).toContain('CLICK')
    // The header row still fits the terminal exactly.
    const header = stripAnsi(rendered).split('\n')[0] ?? ''
    expect(header.length).toBeLessThanOrEqual(60)
  })

  it('keeps transcript hyperlinks intact while dropping their visible parameters', () => {
    const state = initialTranscript()
    state.items = [{ id: 'a', kind: 'assistant', text: 'see [ABC-123](https://tracker.test/browse/ABC-123)' }]
    const raw = renderView({
      rows: 20, columns: 60, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text
    const visible = stripAnsi(raw)
    expect(visible).toContain('ABC-123')
    expect(visible).not.toContain('8;;')
    expect(visible).not.toContain('tracker.test')
    // The transcript still emits the clickable target.
    expect(raw).toContain('\u001b]8;;https://tracker.test/browse/ABC-123\u001b\\')
  })

  it('never paints more rows than the terminal holds', () => {
    // An overshooting frame scrolls the terminal, which desynchronizes the row index an
    // incremental repaint addresses and paints transcript rows over the composer. Each
    // section used to budget itself against `height` alone, so a slash menu plus a queue
    // dock plus a multi-line composer together exceeded it.
    const offenders: string[] = []
    for (const rows of [10, 12, 16, 24, 40]) {
      for (const columns of [40, 80]) {
        for (const inputRows of [0, 1, 3, 6, 10]) {
          for (const dock of [0, 1, 3, 6]) {
            for (const slash of [0, 1, 6]) {
              const state = initialTranscript()
              state.items = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, kind: 'assistant' as const, text: `line ${i}` }))
              state.queue = Array.from({ length: dock }, (_, i) => ({
                id: `q${i}`, placement: 'queued' as const, text: `queued ${i}`, imageCount: 0, fileCount: 0, editable: true,
              }))
              const input = Array.from({ length: inputRows }, (_, i) => `in${i}`).join('\n')
              const renderer = new TerminalRenderer()
              const frame = renderer.render({
                rows, columns, state, input, cursor: input.length,
                overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
                slashSuggestions: suggest(slash), slashSuggestionIndex: 0,
              })
              // A full frame clears and rewrites every row, so its row count is the frame height.
              const painted = frame.text.split('\n').length
              if (painted !== rows) {
                offenders.push(`rows=${String(rows)} input=${String(inputRows)} dock=${String(dock)} slash=${String(slash)} -> ${String(painted)}`)
              }
              if (frame.cursorRow > rows) {
                offenders.push(`cursor rows=${String(rows)} input=${String(inputRows)} dock=${String(dock)} slash=${String(slash)} -> ${String(frame.cursorRow)}`)
              }
            }
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('keeps the composer visible when the slash menu cannot fit', () => {
    // The menu gives up rows before the composer does.
    const state = initialTranscript()
    state.items = [{ id: 'a', kind: 'assistant', text: 'hello' }]
    const frame = new TerminalRenderer().render({
      rows: 10, columns: 60, state, input: 'typing', cursor: 6,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
      slashSuggestions: suggest(6),
      slashSuggestionIndex: 0,
    })
    const rows = stripAnsi(frame.text).split('\n')
    const composerRow = rows.findIndex(line => line.includes('typing'))
    expect(composerRow).toBeGreaterThanOrEqual(0)
    expect(rows.length).toBe(10)
  })

  it('blanks control characters that would move the cursor', () => {
    // A carriage return returns to column 1 and overwrites the row; a raw newline adds a
    // row the frame never budgeted, which shifts the composer.
    const hostile = ['back\bspace', 'bell\u0007x', 'carriage\rreturn', 'new\nline', 'tab\there']
    const offenders: string[] = []
    for (const text of hostile) {
      for (const where of ['assistant', 'title', 'notice', 'tool'] as const) {
        const state = initialTranscript()
        if (where === 'assistant') state.items = [{ id: 'a', kind: 'assistant', text }]
        if (where === 'tool') {
          state.items = [{ id: 't', kind: 'tool', text, toolName: 'bash', toolOutput: text, toolStatus: 'ok' } as never]
        }
        if (where === 'title') state.title = text
        const frame = new TerminalRenderer().render({
          rows: 20, columns: 80, state, input: '', cursor: 0,
          overlay: undefined, expandedTools: true, scroll: LATEST,
          notice: where === 'notice' ? text : undefined,
        })
        // Strip the renderer's own escapes, then look for any remaining control character.
        const visible = stripAnsi(frame.text)
        if (visible.split('\n').length !== 20) {
          offenders.push(`${where}: ${JSON.stringify(text)} -> ${String(visible.split('\n').length)} rows`)
        }
        for (const line of visible.split('\n')) {
          if (/[\u0000-\u001f\u007f]/u.test(line)) offenders.push(`${where}: ${JSON.stringify(text)} leaked a control character`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('reports cache share over every billed prompt bucket', () => {
    // Denominator matches the Web composer: uncached input plus cache read plus cache write.
    expect(cacheHitPercent({ input: 6, output: 1, cacheRead: 2, cacheWrite: 2 })).toBe(20)
    expect(cacheHitPercent({ input: 0, output: 1, cacheRead: 10, cacheWrite: 0 })).toBe(100)
    // Nothing billed yet: no percentage rather than a division by zero.
    expect(cacheHitPercent({ input: 0, output: 5, cacheRead: 0, cacheWrite: 0 })).toBeUndefined()
    expect(cacheHitPercent(undefined)).toBeUndefined()
  })

  it('budgets every row to a section and paints incremental frames like full ones', async () => {
    // A frame that under-counts a section paints transcript rows over the composer, and an
    // incremental frame that disagrees with a full one leaves stale cells from earlier frames.
    const offenders: string[] = []
    for (const rows of [10, 16, 24, 40]) {
      for (const inputRows of [0, 1, 4]) {
        for (const dock of [0, 2, 5]) {
          for (const slash of [0, 3]) {
            const state = initialTranscript()
            state.items = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, kind: 'assistant' as const, text: `line ${i}` }))
            state.queue = Array.from({ length: dock }, (_, i) => ({
              id: `q${i}`, placement: 'queued' as const, text: `queued ${i}`, imageCount: 0, fileCount: 0, editable: true,
            }))
            const input = Array.from({ length: inputRows }, (_, i) => `in${i}`).join('\n')
            const renderer = new TerminalRenderer()
            const options = {
              rows, columns: 80, state, input, cursor: input.length,
              overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
              slashSuggestions: suggest(slash), slashSuggestionIndex: 0,
            }
            const frame = renderer.render(options)
            const painted = frame.text.split('\r\n').length
            if (painted !== rows) offenders.push(`rows=${String(rows)} painted=${String(painted)}`)
            // Growing the draft by one row and back changes the composer's height, which moves
            // every section boundary at once.
            const grown = { ...options, input: `${input}\nx`, cursor: input.length + 2 }
            const incremental = new EmulatedTerminal(80, rows)
            await incremental.write(frame.paint)
            await incremental.write(renderer.render(grown, true).paint)
            await incremental.write(renderer.render(options, true).paint)
            const full = new EmulatedTerminal(80, rows)
            await full.write(new TerminalRenderer().render(options).paint)
            if (incremental.text() !== full.text()) offenders.push(`rows=${String(rows)} input=${String(inputRows)} dock=${String(dock)} slash=${String(slash)} diverged`)
            if (incremental.cursor().y !== full.cursor().y) offenders.push(`rows=${String(rows)} cursor diverged`)
            // Autowrap is restored at the end, or the shell wraps oddly after exit.
            if (!frame.paint.includes('\u001b[?7h')) offenders.push(`rows=${String(rows)} did not restore autowrap`)
            incremental.dispose()
            full.dispose()
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('caps the bottom pane at two thirds and gives the transcript every other row', () => {
    // codex's composer_height_limit: the transcript keeps at least a third of the screen however
    // tall the draft or the dock grows.
    const offenders: string[] = []
    for (const rows of [10, 16, 24, 40, 60]) {
      for (const inputRows of [0, 3, 12, 40]) {
        for (const dock of [0, 3, 8]) {
          const state = initialTranscript()
          state.items = Array.from({ length: 80 }, (_, i) => ({ id: `a${i}`, kind: 'assistant' as const, text: `line ${i}` }))
          state.queue = Array.from({ length: dock }, (_, i) => ({
            id: `q${i}`, placement: 'queued' as const, text: `queued ${i}`, imageCount: 0, fileCount: 0, editable: true,
          }))
          const input = Array.from({ length: inputRows }, (_, i) => `in${i}`).join('\n')
          const frame = renderView({
            rows, columns: 80, state, input, cursor: input.length,
            overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
          })
          const lines = stripAnsi(frame.text).split('\n')
          const area = rows - headerRows(rows)
          const top = lines.findIndex(line => line.startsWith('╭'))
          // Everything from the first dock row (or the composer) to the status row.
          const paneTop = lines.findIndex(line => /^(?: {2}↳ queued| {4}Alt\+Up| {4}\d+ more pending|╭)/u.test(line))
          const bottomRows = rows - paneTop
          if (bottomRows > bottomPaneLimit(area)) offenders.push(`rows=${String(rows)} input=${String(inputRows)} dock=${String(dock)} bottom=${String(bottomRows)}`)
          // One gap row separates the two unless the screen is too short to spare it.
          const gap = area - bottomRows >= 2 ? 1 : 0
          if (frame.transcriptRows < 1 || frame.transcriptRows !== area - bottomRows - gap) offenders.push(`rows=${String(rows)} input=${String(inputRows)} dock=${String(dock)} transcript=${String(frame.transcriptRows)}`)
          if (top < 0 || frame.cursorRow <= top || frame.cursorRow >= rows) offenders.push(`rows=${String(rows)} input=${String(inputRows)} cursor=${String(frame.cursorRow)}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('paints slash suggestions over the transcript without moving the composer', () => {
    const state = initialTranscript()
    state.items = Array.from({ length: 40 }, (_, i) => ({ id: `a${i}`, kind: 'assistant' as const, text: `line ${i}` }))
    const base = {
      rows: 24, columns: 80, state, input: '/', cursor: 1,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }
    const closed = stripAnsi(renderView(base).text).split('\n')
    const open = renderView({ ...base, slashSuggestions: suggest(4), slashSuggestionIndex: 0 })
    const opened = stripAnsi(open.text).split('\n')
    const composer = closed.findIndex(line => line.startsWith('╭'))
    expect(opened.findIndex(line => line.startsWith('╭'))).toBe(composer)
    // The four menu rows replace the gap and the three transcript rows above it; nothing else moves.
    expect(opened.slice(composer - 4, composer).map(line => line.trim().replace(/^❯ /u, '').replace(/ +/gu, ' '))).toEqual(['/cmd0 d', '/cmd1 d', '/cmd2 d', '/cmd3 d'])
    expect(opened.slice(0, composer - 4)).toEqual(closed.slice(0, composer - 4))
    expect(opened.slice(composer)).toEqual(closed.slice(composer))
    // A covered row is not selectable.
    expect(open.selectionRegion?.rows.at(-1)).toBe('')
  })

  it('starts a short conversation at the top of the transcript area', () => {
    const state = initialTranscript()
    state.items = [{ id: 'a', kind: 'assistant', text: 'only reply' }]
    const lines = stripAnsi(renderView({
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text).split('\n')
    expect(lines.findIndex(line => line.includes('only reply'))).toBeLessThanOrEqual(2)
  })

  it('keeps the transcript in view while an approval waits above the composer', () => {
    const state = initialTranscript()
    state.items = Array.from({ length: 40 }, (_, i) => ({ id: `a${i}`, kind: 'assistant' as const, text: `line ${i}` }))
    const frame = renderView({
      rows: 30, columns: 80, state, input: 'draft', cursor: 5,
      overlay: { kind: 'approval', request: { toolName: 'bash', reason: 'write outside workspace' }, resolve: () => {} },
      expandedTools: false, scroll: LATEST, notice: undefined,
    })
    const lines = stripAnsi(frame.text).split('\n')
    const approval = lines.findIndex(line => line.includes('Approval required'))
    const composer = lines.findIndex(line => line.startsWith('╭'))
    expect(lines.slice(1, approval).join('\n')).toContain('line 39')
    expect(approval).toBeGreaterThan(0)
    expect(approval).toBeLessThan(composer)
    expect(lines[composer + 1]).toContain('draft')
    expect(frame.scrollBy(-1).kind).toBe('reading')
  })

  it('keeps a reading position on its content as rows arrive and the terminal resizes', () => {
    const state = initialTranscript()
    const reply = (i: number) => ({ id: `a${String(i)}`, kind: 'assistant' as const, text: `reply ${String(i)} ${'word '.repeat(30)}` })
    state.items = Array.from({ length: 30 }, (_, i) => reply(i))
    const options = {
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, notice: undefined,
    }
    const renderer = new TerminalRenderer()
    const latest = renderer.render({ ...options, scroll: LATEST })
    const back = latest.scrollBy(-20)
    const reading = renderer.render({ ...options, scroll: back })
    const topText = (frame: { readonly selectionRegion: { readonly rows: readonly string[] } | undefined }) =>
      frame.selectionRegion?.rows.find(row => row.trim() !== '')?.trim()
    const pinned = topText(reading)
    expect(reading.position.kind).toBe('reading')
    // Reading back draws codex's clickable control centred in the gap row above the composer,
    // and the status row drops its own hint; at the bottom the control is gone.
    const control = reading.followControl
    expect(control).toBeDefined()
    const controlRow = stripAnsi(reading.text).split(/\r?\n/u)[(control?.row ?? 0) - 1] ?? ''
    expect(controlRow.trim()).toBe('↓ Back to bottom · esc')
    expect(controlRow.slice((control?.start ?? 0) - 1, control?.end).trim()).toBe('↓ Back to bottom · esc')
    // The status row carries no reading hint of its own: the control is the way back.
    expect(stripAnsi(reading.text)).not.toContain('↓ bottom · Esc')
    const selecting = renderer.render({
      ...options, scroll: back, selection: { anchor: { column: 3, row: 3 }, head: { column: 9, row: 3 }, dragging: true },
    })
    expect(selecting.followControl).toBeUndefined()
    expect(stripAnsi(selecting.text)).not.toMatch(/bottom/iu)
    expect(latest.followControl).toBeUndefined()
    expect(stripAnsi(latest.text)).not.toContain('Back to bottom')
    // A terminal too narrow for the long label gets a shorter one.
    const slim = renderer.render({ ...options, columns: 22, scroll: back })
    expect(stripAnsi(slim.text)).toContain('↓ Bottom ')

    // New replies stream in below: a row count from the bottom would slide, the anchor does not.
    const grown = { ...state, items: [...state.items, reply(30), reply(31), reply(32)] }
    const after = renderer.render({ ...options, state: grown, scroll: reading.position })
    expect(topText(after)).toBe(pinned)

    // A narrower terminal rewraps every reply; the view still opens inside the same reply.
    const narrow = renderer.render({ ...options, columns: 50, state: grown, scroll: after.position })
    expect(after.position.kind === 'reading' && narrow.position.kind === 'reading').toBe(true)
    if (after.position.kind === 'reading' && narrow.position.kind === 'reading') {
      expect(narrow.position.key).toBe(after.position.key)
      expect(narrow.position.span).toBeGreaterThan(after.position.span)
    }
  })

  it('returns to the latest rows once scrolling reaches the bottom', () => {
    const state = initialTranscript()
    state.items = Array.from({ length: 40 }, (_, i) => ({ id: `a${String(i)}`, kind: 'assistant' as const, text: `line ${String(i)}` }))
    const options = {
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, notice: undefined,
    }
    const renderer = new TerminalRenderer()
    const back = renderer.render({ ...options, scroll: LATEST }).scrollBy(-5)
    const reading = renderer.render({ ...options, scroll: back })
    expect(reading.scrollBy(3).kind).toBe('reading')
    expect(reading.scrollBy(5)).toEqual(LATEST)
    // Scrolling far past the top stays on the first row instead of piling up offset.
    const top = renderer.render({ ...options, scroll: reading.scrollBy(Number.NEGATIVE_INFINITY) })
    expect(top.selectionRegion?.rows[0]).toContain('line 0')
    expect(top.scrollBy(1).kind).toBe('reading')
  })

  it('holds a reading position at the bottom while a selection pins it', () => {
    const state = initialTranscript()
    state.items = Array.from({ length: 40 }, (_, i) => ({ id: `a${String(i)}`, kind: 'assistant' as const, text: `line ${String(i)}` }))
    const options = {
      rows: 24, columns: 80, state, input: '', cursor: 0,
      overlay: undefined, expandedTools: false, notice: undefined,
    }
    const renderer = new TerminalRenderer()
    const pinned = renderer.render({ ...options, scroll: LATEST }).scrollBy(0)
    expect(renderer.render({ ...options, scroll: pinned }).position).toEqual(LATEST)
    const held = renderer.render({ ...options, scroll: pinned, holdPosition: true })
    expect(held.position.kind).toBe('reading')
    const grown = { ...state, items: [...state.items, { id: 'new', kind: 'assistant' as const, text: 'streamed' }] }
    const after = renderer.render({ ...options, state: grown, scroll: held.position, holdPosition: true })
    expect(after.selectionRegion?.rows).toEqual(held.selectionRegion?.rows)
  })

  it('keeps double-width glyphs off the last column of a row', () => {
    // A wide glyph cannot straddle the final column: the terminal folds it first, so a row
    // whose cell sum fits can still occupy two terminal rows — and every row below it, the
    // composer included, then lands one line lower than the frame budgeted.
    const offenders: string[] = []
    const cellWidth = (text: string): number =>
      Array.from(text).reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)
    for (const columns of [20, 21, 40, 41, 80]) {
      for (const text of ['a中a中a中a中', '中'.repeat(12), '中文中文中文中文中文中文', '1234567中x']) {
        const state = initialTranscript()
        state.items = [{ id: 'a', kind: 'assistant', text }]
        const frame = new TerminalRenderer().render({
          rows: 20, columns, state, input: '', cursor: 0,
          overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
        })
        const rows = stripAnsi(frame.text).split('\n')
        for (const [index, row] of rows.entries()) {
          const width = cellWidth(row)
          if (width > columns) offenders.push(`cols=${String(columns)} row=${String(index + 1)} width=${String(width)}`)
          // A row that ends exactly on a wide glyph would have been folded by the terminal.
          if (width === columns && /[\u2e80-\ua4cf\uac00-\ud7a3\uff00-\uff60]$/u.test(row)) {
            offenders.push(`cols=${String(columns)} row=${String(index + 1)} ends on a wide glyph`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('keeps a wide glyph off the last column so the terminal never folds a row', () => {
    // The transcript is indented after wrapping, so a row that ends exactly at the last column
    // makes the terminal fold a trailing wide glyph. That extra row is invisible to this
    // renderer but shifts everything below it, which is how transcript rows end up where the
    // composer should be.
    const offenders: string[] = []
    const cellWidth = (text: string): number =>
      Array.from(text).reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)
    for (const columns of [20, 21, 40, 41, 80]) {
      for (const text of ['中'.repeat(12), '中文中文中文中文中文中文', 'a中a中a中a中', '1234567中x']) {
        const state = initialTranscript()
        state.items = [{ id: 'a', kind: 'assistant', text }]
        const frame = new TerminalRenderer().render({
          rows: 20, columns, state, input: '', cursor: 0,
          overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
        })
        for (const [index, row] of stripAnsi(frame.text).split('\n').entries()) {
          const width = cellWidth(row)
          if (width > columns) offenders.push(`cols=${String(columns)} row=${String(index + 1)} wide`)
          if (width === columns && /[\u2e80-\ua4cf\uac00-\ud7a3\uff00-\uff60]$/u.test(row)) {
            offenders.push(`cols=${String(columns)} row=${String(index + 1)} ends on a wide glyph`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('shows a Host-queued notice by its summary, without the recall hint', () => {
    const state = initialTranscript()
    state.running = true
    state.queue = [{
      id: 'n1', placement: 'context', text: 'background job bash-1 finished', imageCount: 0, fileCount: 0, editable: false,
      summary: 'bash query.sh completed',
    }]
    const text = stripAnsi(renderView({
      rows: 16, columns: 80, state, input: '', cursor: 0, overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined,
    }).text)
    expect(text).toContain('notice: bash query.sh completed')
    expect(text).not.toContain('steer:')
    expect(text).not.toContain('Alt+Up recall')
  })

  it('draws a suggestion dim in an empty composer only', () => {
    const options = {
      rows: 12, columns: 60, state: initialTranscript(), cursor: 0, overlay: undefined, expandedTools: false,
      scroll: LATEST, notice: undefined,
    } as const
    const empty = renderView({ ...options, input: '', placeholder: 'sort them by count' }).text
    expect(stripAnsi(empty)).toMatch(/❯ sort them by count\s*│/u)
    expect(empty).toContain('\u001b[2msort them by count')
    const typed = stripAnsi(renderView({ ...options, input: 'no', cursor: 2, placeholder: 'sort them by count' }).text)
    expect(typed).not.toContain('sort them by count')
  })
})

function stripAnsi(value: string): string {
  return value
    .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\](?:[^\u0007\u001b]|\u001b(?!\\))*(?:\u0007|\u001b\\)/gu, '')
    // Frames break rows with CRLF so the cursor returns to column 1 regardless of how the
    // terminal expands LF; the visible text keeps only the newline.
    .replaceAll('\r\n', '\n')
}

describe('session picker', () => {
  const now = Date.UTC(2026, 11, 9, 12)
  const summary = (id: string, title: string, minutesAgo: number, extra: { cwd?: string; running?: boolean } = {}) => ({
    sessionId: brandString<SessionId>(id),
    updatedAt: now - minutesAgo * 60_000,
    agentAvailable: false,
    running: extra.running ?? false,
    blank: false,
    ...(extra.cwd === undefined ? {} : { cwd: extra.cwd }),
    projections: { values: { title } },
  })

  it('gives each Session a title row over a dim details row, apart from the next', () => {
    const items = [
      summary('a', 'Fix the loop numbers', 3, { cwd: '/srv/repo', running: true }),
      summary('b', 'Restyle tables', 60 * 26),
    ]
    const lines = sessionOverlayLines({ kind: 'sessions', items, index: 0 }, 60, 20, 'b', now).map(stripAnsi)
    expect(lines).toEqual([
      'Sessions',
      '',
      '  ❯ Fix the loop numbers',
      '    3m ago · /srv/repo · running',
      '',
      '    Restyle tables',
      '    1d ago · current',
      '',
      '↑/↓ choose · Enter open · Esc close',
    ])
  })

  it('shows as many Sessions as fit and where the highlight is', () => {
    const items = Array.from({ length: 10 }, (_, index) => summary(String(index), `Session ${String(index)}`, index))
    const lines = sessionOverlayLines({ kind: 'sessions', items, index: 9 }, 60, 12, undefined, now).map(stripAnsi)
    expect(lines[0]).toBe('Sessions 10/10')
    expect(lines.filter(line => line.startsWith('  ❯ ') || /^ {4}Session/u.test(line))).toEqual([
      '    Session 7',
      '    Session 8',
      '  ❯ Session 9',
    ])
  })

  it('ages a Session in its largest whole unit and dates it past a month', () => {
    expect(sessionAge(now - 10_000, now)).toBe('just now')
    expect(sessionAge(now - 59 * 60_000, now)).toBe('59m ago')
    expect(sessionAge(now - 5 * 3_600_000, now)).toBe('5h ago')
    expect(sessionAge(now - 29 * 86_400_000, now)).toBe('29d ago')
    expect(sessionAge(new Date(2026, 0, 2).getTime(), now)).toBe('2026-01-02')
  })
})

describe('composer argument hint', () => {
  it('draws the hint dim after the typed command and keeps it out of the draft', () => {
    const view = (input: string, argumentHint?: string) => renderView({
      rows: 12, columns: 60, state: initialTranscript(), input, cursor: input.length,
      overlay: undefined, expandedTools: false, scroll: LATEST, notice: undefined, argumentHint,
    })
    const frame = view('/resume', '[session ID or search term]')
    expect(stripAnsi(frame.text)).toMatch(/│ ❯ \/resume \[session ID or search term\] +│/u)
    expect(frame.text).toContain('\u001b[2m[session ID or search term]')
    expect(stripAnsi(view('/resume ', '[session ID or search term]').text)).toMatch(/│ ❯ \/resume \[session ID/u)
  })
})

describe('moveCursorByRow', () => {
  it('keeps the wanted column across a shorter line and ends at the text ends', () => {
    const draft = 'abcdef\nxy\nuvwxyz'
    const middle = moveCursorByRow(draft, 15, 80, -1)
    expect(middle).toEqual({ cursor: 9, goal: 5 })
    expect(moveCursorByRow(draft, middle.cursor, 80, -1, middle.goal)).toEqual({ cursor: 5, goal: 5 })
    expect(moveCursorByRow(draft, middle.cursor, 80, 1, middle.goal)).toEqual({ cursor: 15, goal: 5 })
    expect(moveCursorByRow(draft, 5, 80, -1)).toEqual({ cursor: 0 })
    expect(moveCursorByRow(draft, 12, 80, 1)).toEqual({ cursor: 16 })
    expect(moveCursorByRow('a\n\nb', 3, 80, -1)).toEqual({ cursor: 2, goal: 0 })
  })

  it('moves by painted rows when a line wraps, counting wide characters as two cells', () => {
    // A 25-column terminal leaves 20 cells for the draft.
    const wrapped = 'x'.repeat(50)
    expect(moveCursorByRow(wrapped, 45, 25, -1)).toEqual({ cursor: 25, goal: 5 })
    expect(moveCursorByRow(wrapped, 25, 25, 1)).toEqual({ cursor: 45, goal: 5 })
    expect(moveCursorByRow(wrapped, 0, 25, 1)).toEqual({ cursor: 21, goal: 0 })
    expect(moveCursorByRow('中文字符\nabcdef', 9, 80, -1)).toEqual({ cursor: 2, goal: 4 })
    expect(moveCursorByRow('中文字符\nabcdef', 8, 80, -1)).toEqual({ cursor: 1, goal: 3 })
  })

  it('starts a shell line behind its hidden mark', () => {
    expect(moveCursorByRow('!ls\npwd', 5, 80, -1)).toEqual({ cursor: 2, goal: 1 })
    expect(moveCursorByRow('!ls\npwd', 2, 80, -1)).toEqual({ cursor: 1 })
  })
})

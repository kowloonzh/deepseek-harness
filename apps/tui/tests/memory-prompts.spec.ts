/** Transcript rendering, extraction reply parsing, and summary bounds of the memory plugin. */

import { describe, expect, it } from 'vitest'
import { boundSummary, parseExtractionOutput, readPathText, renderTranscript } from '../src/host/memory-prompts.ts'

const limits = { maxChars: 10_000, maxToolChars: 20 }

describe('renderTranscript', () => {
  it('renders human prompts, assistant text, and clipped tool items, leaving out Host context', () => {
    const text = renderTranscript([
      { type: 'user/message', data: { content: 'injected reminder', source: { kind: 'tui-memory' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'fix the build' }], source: { kind: 'user' } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'looking' }] } } },
      { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"pnpm run build --filter everything"}' } },
      { type: 'tool/result', data: { message: { content: 'x'.repeat(100), isError: true } } },
      { type: 'session/meta', data: {} },
    ], limits)
    expect(text).toContain('[user]\nfix the build')
    expect(text).not.toContain('injected reminder')
    expect(text).toContain('[assistant]\nlooking')
    expect(text).toContain('[tool call: bash]')
    expect(text).toContain('[tool error]')
    expect(text).not.toContain('x'.repeat(100))
  })

  it('is empty for a Session without a human prompt', () => {
    expect(renderTranscript([
      { type: 'assistant/message', data: { message: { content: 'hello' } } },
    ], limits)).toBe('')
  })

  it('cuts a long Session to the bound', () => {
    const events = Array.from({ length: 200 }, (_, index) => ({
      type: 'user/message',
      data: { content: `prompt ${String(index)} ${'y'.repeat(100)}`, source: { kind: 'user' } },
    }))
    const text = renderTranscript(events, { maxChars: 2_000, maxToolChars: 20 })
    expect(text.length).toBeLessThan(2_200)
    expect(text).toContain('prompt 0 ')
    expect(text).toContain('prompt 199 ')
  })
})

describe('parseExtractionOutput', () => {
  it('reads the object, also inside a code fence', () => {
    const reply = 'Here:\n```json\n{"rollout_summary":" s ","raw_memory":"m","rollout_slug":"fix-build"}\n```'
    expect(parseExtractionOutput(reply)).toEqual({ rawMemory: 'm', summary: 's', slug: 'fix-build' })
  })

  it('accepts an empty memory and refuses a reply without the fields', () => {
    expect(parseExtractionOutput('{"rollout_summary":"","raw_memory":"","rollout_slug":""}'))
      .toEqual({ rawMemory: '', summary: '', slug: '' })
    expect(parseExtractionOutput('{"raw_memory":"m"}')).toBeUndefined()
    expect(parseExtractionOutput('no json')).toBeUndefined()
    expect(parseExtractionOutput('{not json}')).toBeUndefined()
  })
})

describe('boundSummary', () => {
  it('keeps a short summary and cuts a long one at a line', () => {
    expect(boundSummary('v1\nshort\n', 100)).toBe('v1\nshort')
    const long = Array.from({ length: 50 }, (_, index) => `line ${String(index)}`).join('\n')
    const cut = boundSummary(long, 100)
    expect(cut.endsWith('[... summary cut; search MEMORY.md for more ...]')).toBe(true)
    expect(cut.split('\n').slice(0, -1).every(line => /^line \d+$/u.test(line))).toBe(true)
  })
})

describe('readPathText', () => {
  it('names the folder and carries the summary', () => {
    const text = readPathText('/home/u/.dsh/memory', 'v1\nprefers pnpm')
    expect(text).toContain('/home/u/.dsh/memory')
    expect(text).toContain('prefers pnpm')
  })
})

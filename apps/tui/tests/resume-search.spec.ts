/** `/resume <term>`: opening a Session by id and searching the rest. */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, SessionSummary } from '@deepseek-ai/dsh-api-remotes/client'
import { commandArgumentHint } from '../src/app.ts'
import { lookupSessions } from '../src/ui.ts'

const session = (id: string, title: string | undefined, cwd?: string): SessionSummary => ({
  sessionId: brandString<SessionId>(id),
  updatedAt: 0,
  agentAvailable: false,
  running: false,
  blank: false,
  ...(cwd === undefined ? {} : { cwd }),
  ...(title === undefined ? {} : { projections: { values: { title } } }),
} as SessionSummary)

const items = [
  session('session-aaaa1111', 'Restyle tables', '/home/u/dsh'),
  session('session-bbbb2222', 'Deploy controller', '/home/u/xcloud-controller'),
  session('session-aaaa3333', 'Fix table width in xcloud', '/home/u/other'),
  session('session-cccc4444', undefined, '/home/u/notes'),
]

const ids = (term: string): string[] => {
  const found = lookupSessions(items, term)
  return found.kind === 'matches' ? found.items.map(item => String(item.sessionId)) : [`open:${String(found.sessionId)}`]
}

describe('/resume lookup', () => {
  it('opens a Session its full id or a unique id prefix names', () => {
    expect(ids('session-bbbb2222')).toEqual(['open:session-bbbb2222'])
    expect(ids('bbbb')).toEqual(['open:session-bbbb2222'])
    expect(ids('session-cccc')).toEqual(['open:session-cccc4444'])
  })

  it('searches when a prefix names several Sessions or is too short to name one', () => {
    // `aaaa` prefixes two ids and appears in no title or directory, so both match by id.
    expect(ids('aaaa')).toEqual(['session-aaaa1111', 'session-aaaa3333'])
    expect(ids('ccc')).toEqual(['session-cccc4444'])
  })

  it('ranks title matches first and matches letters in order only when nothing else does', () => {
    // Both titles hold "table"; "xcloud" is in one title and one directory.
    expect(ids('TABLE')).toEqual(['session-aaaa1111', 'session-aaaa3333'])
    expect(ids('xcloud')).toEqual(['session-aaaa3333', 'session-bbbb2222'])
    // Every word must match; letters in order match the title "Deploy controller".
    expect(ids('dply ctrl')).toEqual(['session-bbbb2222'])
    // A substring match leaves out titles that only hold the letters in order.
    expect(ids('notes')).toEqual(['session-cccc4444'])
    expect(ids('zzz')).toEqual([])
  })
})

describe('command argument hint', () => {
  it('shows for a bare local command name and hides once an argument starts', () => {
    expect(commandArgumentHint('/resume')).toBe('[session ID or search term]')
    expect(commandArgumentHint('/resume  ')).toBe('[session ID or search term]')
    expect(commandArgumentHint('/rename')).toBe('<name>')
    expect(commandArgumentHint('/resume x')).toBeUndefined()
    expect(commandArgumentHint('/res')).toBeUndefined()
    expect(commandArgumentHint('/help')).toBeUndefined()
  })
})

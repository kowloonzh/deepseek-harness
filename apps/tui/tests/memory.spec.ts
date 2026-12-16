/** `/memory` argument and request parsing, and the profile switch behind `/memory off|on`. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, memoryRoot } from '../src/host/memory.ts'
import { parseMemoryArguments, parseMemoryCommandRequest } from '../src/memory.ts'
import { MEMORY_ENTRY, entryBlock, isLoopbackUrl, setHostPluginDisabled, webProfilePatchPath, withEntry, withEntryDisabled } from '../src/suggest.ts'

describe('parseMemoryArguments', () => {
  it('reads status, run, and note requests', () => {
    expect(parseMemoryArguments('')).toEqual({ op: 'status' })
    expect(parseMemoryArguments(' status ')).toEqual({ op: 'status' })
    expect(parseMemoryArguments('run')).toEqual({ op: 'run' })
    expect(parseMemoryArguments('note  prefer pnpm\nalways ')).toEqual({ op: 'note', text: 'prefer pnpm\nalways' })
  })

  it('refuses an empty note and unknown words', () => {
    expect(parseMemoryArguments('note')).toBeUndefined()
    expect(parseMemoryArguments('note   ')).toBeUndefined()
    expect(parseMemoryArguments('notes x')).toBeUndefined()
    expect(parseMemoryArguments('clear')).toBeUndefined()
  })
})

describe('parseMemoryCommandRequest', () => {
  it('accepts the requests the TUI sends', () => {
    expect(parseMemoryCommandRequest('{"op":"status"}')).toEqual({ op: 'status' })
    expect(parseMemoryCommandRequest('{"op":"run"}')).toEqual({ op: 'run' })
    expect(parseMemoryCommandRequest('{"op":"note","text":" x "}')).toEqual({ op: 'note', text: 'x' })
  })

  it('refuses anything else', () => {
    expect(parseMemoryCommandRequest('status')).toBeUndefined()
    expect(parseMemoryCommandRequest('null')).toBeUndefined()
    expect(parseMemoryCommandRequest('{"op":"note","text":"  "}')).toBeUndefined()
    expect(parseMemoryCommandRequest('{"op":"note"}')).toBeUndefined()
    expect(parseMemoryCommandRequest('{"op":"drop"}')).toBeUndefined()
  })
})

describe('isLoopbackUrl', () => {
  it('tells local Hosts from remote ones', () => {
    expect(isLoopbackUrl('http://127.0.0.1:4000/?token=x')).toBe(true)
    expect(isLoopbackUrl('http://localhost:4000')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:4000')).toBe(true)
    expect(isLoopbackUrl('https://dsh.example.com')).toBe(false)
    expect(isLoopbackUrl('not a url')).toBe(false)
  })
})

describe('withEntryDisabled', () => {
  const block = entryBlock('/opt/tui/host/memory.js', MEMORY_ENTRY)
  const patch = `plugins:\n  - id: other\n${block}`

  it('adds one disabled line and removes it again', () => {
    const off = withEntryDisabled(patch, MEMORY_ENTRY, true)
    expect(off).toContain('    - id: tui-memory\n      disabled: true\n      name: "/opt/tui/host/memory.js"')
    expect(withEntryDisabled(off ?? '', MEMORY_ENTRY, true)).toBe(off)
    expect(withEntryDisabled(off ?? '', MEMORY_ENTRY, false)).toBe(patch)
  })

  it('keeps the disabled line when the TUI updates the plugin path', () => {
    const off = withEntryDisabled(patch, MEMORY_ENTRY, true) ?? ''
    const moved = withEntry(off, '/opt/tui2/host/memory.js', MEMORY_ENTRY).text ?? ''
    expect(moved).toContain('disabled: true')
    expect(moved).toContain('name: "/opt/tui2/host/memory.js"')
  })

  it('leaves a missing or hand-edited block alone', () => {
    expect(withEntryDisabled('plugins: []\n', MEMORY_ENTRY, true)).toBeUndefined()
    expect(withEntryDisabled(`${MEMORY_ENTRY.begin}\n- insert: []\n${MEMORY_ENTRY.end}\n`, MEMORY_ENTRY, true)).toBeUndefined()
  })
})

describe('setHostPluginDisabled', () => {
  it('says why an entry was not switched', () => {
    const env = { DSH_HOME: mkdtempSync(join(tmpdir(), 'dsh-tui-memory-switch-')) }
    const path = webProfilePatchPath(env)
    try {
      expect(setHostPluginDisabled(MEMORY_ENTRY, true, undefined, env)).toBe('missing')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'plugins: []\n')
      expect(setHostPluginDisabled(MEMORY_ENTRY, true, undefined, env)).toBe('missing')
      writeFileSync(path, `${MEMORY_ENTRY.begin}\n- insert: []\n${MEMORY_ENTRY.end}\n`)
      expect(setHostPluginDisabled(MEMORY_ENTRY, true, undefined, env)).toBe('edited')
      writeFileSync(path, entryBlock('/opt/tui/host/memory.js', MEMORY_ENTRY))
      expect(setHostPluginDisabled(MEMORY_ENTRY, true, undefined, env)).toBe('switched')
      expect(readFileSync(path, 'utf8')).toContain('disabled: true')
    } finally {
      rmSync(env.DSH_HOME, { recursive: true, force: true })
    }
  })
})

describe('memory folder setting', () => {
  it('expands ~ and refuses a relative folder', () => {
    expect(memoryRoot({ root: '~/memory/' })).toBe(join(homedir(), 'memory'))
    expect(memoryRoot({}, { DSH_HOME: '~/dsh' })).toBe(join(homedir(), 'dsh', 'memory'))
    expect(Config['~standard'].validate({ root: '~/memory' })).not.toHaveProperty('issues')
    expect(Config['~standard'].validate({ root: 'memory' })).toHaveProperty('issues')
  })
})

/** Delegation instructions held by stored Sessions. */

import { describe, expect, it } from 'vitest'
import { terminalCommandName } from '../src/app.ts'
import { delegateCommandOfText } from '../src/delegate.ts'

describe('stored delegation instructions', () => {
  it('show as the command typed', () => {
    const task = 'review it\n\nSteps:\n1. keep this line'
    for (const agent of ['agy', 'codex', 'claude']) {
      const text = `/${agent}: delegate the following subtask to the external \`${agent}\` coding agent and report the result back to me.\n\nSubtask:\n${task}\n\nSteps:\n1. Write a complete, self-contained prompt for ${agent}. It sees nothing of this conversation.`
      expect(delegateCommandOfText(text)).toBe(`/${agent} ${task}`)
    }
    expect(delegateCommandOfText('/agy: something else')).toBe('/agy: something else')
    expect(delegateCommandOfText('plain prompt')).toBe('plain prompt')
  })

  it('belong to names that are no terminal commands, so a skill can use them', () => {
    for (const agent of ['agy', 'codex', 'claude']) expect(terminalCommandName(`/${agent} fix the build`)).toBeUndefined()
  })
})

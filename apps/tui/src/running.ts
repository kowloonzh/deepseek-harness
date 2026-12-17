/** The text behind `dsh tui --running`: which Sessions a Host stop would interrupt. */

import type { SessionId, SessionSummary } from '@deepseek-ai/dsh-api-remotes/client'
import { messages } from './locale.ts'
import { sessionTitleText } from './ui.ts'

/**
 * List the Sessions with a running turn, counting running subagents under the Session that
 * started them, directly or through another subagent.
 * @param items - every Session the Host lists.
 * @returns one line per Session with its id, title, and what runs; empty when nothing runs.
 */
export function describeRunning(items: readonly SessionSummary[]): string[] {
  const byId = new Map(items.map(item => [item.sessionId, item]))
  const groups = new Map<SessionId, { self: boolean; subagents: number }>()
  for (const item of items) {
    if (!item.running) continue
    let root = item
    const seen = new Set([item.sessionId])
    while (root.origin === 'subagent' && root.parentSessionId !== undefined && !seen.has(root.parentSessionId)) {
      const parent = byId.get(root.parentSessionId)
      if (parent === undefined) break
      seen.add(parent.sessionId)
      root = parent
    }
    const group = groups.get(root.sessionId) ?? { self: false, subagents: 0 }
    if (root === item) group.self = true
    else group.subagents += 1
    groups.set(root.sessionId, group)
  }
  return [...groups].map(([sessionId, { self, subagents }]) => {
    const item = byId.get(sessionId)
    const title = (item === undefined ? undefined : sessionTitleText(item)) ?? messages.unnamedSession
    const count = `${String(subagents)} ${subagents === 1 ? 'subagent' : 'subagents'} running`
    const work = [...(self ? ['turn running'] : []), ...(subagents > 0 ? [count] : [])].join(', ')
    return `${sessionId} · ${title.replaceAll(/\s+/gu, ' ')} · ${work}`
  })
}

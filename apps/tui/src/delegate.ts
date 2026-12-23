/** Display of the delegation instructions that stored Sessions hold from `/agy`, `/codex`, and `/claude`. */

/** The opening lines of a delegation instruction, up to the subtask. */
const DELEGATE_HEADER = new RegExp(
  '^/(agy|codex|claude): delegate the following subtask to the external `\\1` coding agent and report the result back to me\\.\\n\\nSubtask:\\n',
  'u',
)

/**
 * The command a stored delegation instruction came from, for showing it in the transcript as typed.
 * @param text - a user message.
 * @returns `/<agent> <subtask>` for a delegation instruction; other text unchanged.
 */
export function delegateCommandOfText(text: string): string {
  const header = DELEGATE_HEADER.exec(text)
  if (header === null) return text
  const end = text.lastIndexOf(`\n\nSteps:\n1. Write a complete, self-contained prompt for ${header[1] ?? ''}.`)
  if (end < header[0].length) return text
  return `/${header[1] ?? ''} ${text.slice(header[0].length, end)}`
}

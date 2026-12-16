#!/usr/bin/env node
// dsh-delegate-progress: turn the stream-json output of `agy -p` or `claude -p` into a readable
// progress feed, so a delegated run shows the agent's text and tool calls while it works.
//
//   <agent> -p ... --output-format stream-json | node dsh-delegate-progress.mjs \
//     --agent <agy|claude> --result FILE --events FILE
//
// Each input line is appended to --events unchanged. The final answer of the `result` event goes
// to --result; when the stream has no result event, the lines that are not events go there instead,
// so an agent whose arguments select another output format still leaves its report. Progress goes to
// stdout. The exit status is 0 unless the arguments are wrong; the caller takes the agent's own.

import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const options = new Map()
for (let i = 2; i < process.argv.length; i += 2) options.set(process.argv[i], process.argv[i + 1] ?? '')
const agent = options.get('--agent')
const resultFile = options.get('--result')
const eventsFile = options.get('--events')
if ((agent !== 'agy' && agent !== 'claude') || !resultFile || !eventsFile) {
  process.stderr.write('usage: dsh-delegate-progress.mjs --agent <agy|claude> --result FILE --events FILE\n')
  process.exit(2)
}

/** Longest tool argument or result line printed, in characters. */
const WIDTH = 160
let result
const plain = []
// True while the last text written to stdout did not end in a newline.
let open = false

function write(text) {
  if (text === '') return
  process.stdout.write(text)
  open = !text.endsWith('\n')
}

function line(text) {
  write(`${open ? '\n' : ''}${text}\n`)
}

function oneLine(text) {
  const flat = String(text).replace(/\s+/gu, ' ').trim()
  return flat.length > WIDTH ? `${flat.slice(0, WIDTH - 1)}…` : flat
}

/** The argument that says most about a tool call: a command, path, pattern, or URL. */
function toolSummary(input) {
  if (input === null || typeof input !== 'object') return ''
  for (const key of ['command', 'CommandLine', 'file_path', 'AbsolutePath', 'path', 'pattern', 'Query', 'query', 'url', 'Url', 'description']) {
    if (typeof input[key] === 'string' && input[key] !== '') return oneLine(input[key])
  }
  return oneLine(JSON.stringify(input))
}

function seconds(value) {
  return typeof value === 'number' ? ` ${value.toFixed(1)}s` : ''
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

function agyEvent(event) {
  if (event.event === 'init') {
    line(`agy started in ${event.init?.cwd ?? '.'}`)
    return
  }
  if (event.event === 'result') {
    const value = event.result ?? {}
    result = typeof value.response === 'string' ? value.response : ''
    line(`agy finished: ${value.status ?? 'unknown'}${seconds(value.duration_seconds)}`)
    return
  }
  const step = event.step_update
  if (event.event !== 'step_update' || !step) return
  if (step.step_type === 'agent_response') {
    if (typeof step.text_delta === 'string') write(step.text_delta)
    return
  }
  if (step.step_type !== 'tool') return
  const name = step.tool_name ?? step.tool_info?.name ?? 'tool'
  if (step.state === 'ACTIVE') {
    line(`▸ ${name}: ${toolSummary(step.tool_info?.parameters)}`)
  } else if (step.state === 'DONE') {
    line(`  ✓ ${name}${seconds(step.duration_seconds)}`)
  } else if (typeof step.state === 'string') {
    line(`  ✗ ${name} ${step.state.toLowerCase()}${seconds(step.duration_seconds)}`)
  }
}

function claudeEvent(event) {
  if (event.type === 'system' && event.subtype === 'init') {
    line(`claude started in ${event.cwd ?? '.'}${event.model ? ` (${event.model})` : ''}`)
    return
  }
  if (event.type === 'result') {
    result = typeof event.result === 'string' ? event.result : ''
    line(`claude finished: ${event.is_error ? `error (${event.subtype ?? 'unknown'})` : 'success'}${seconds((event.duration_ms ?? NaN) / 1000)}`)
    return
  }
  const content = event.message?.content
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (part?.type === 'text' && event.type === 'assistant') {
      line(part.text)
    } else if (part?.type === 'tool_use') {
      line(`▸ ${part.name}: ${toolSummary(part.input)}`)
    } else if (part?.type === 'tool_result') {
      const first = oneLine(textOf(part.content).split('\n').find(text => text.trim() !== '') ?? '')
      line(part.is_error ? `  ✗ ${first}` : `  ✓${first ? ` ${first}` : ''}`)
    }
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const raw of input) {
  appendFileSync(eventsFile, `${raw}\n`)
  let event
  try {
    event = JSON.parse(raw)
  } catch (error) {
    // Not JSON: the agent's arguments chose another output format, so the line passes on below.
    void error
  }
  if (typeof event?.[agent === 'agy' ? 'event' : 'type'] !== 'string') {
    plain.push(raw)
    line(raw)
    continue
  }
  if (agent === 'agy') agyEvent(event)
  else claudeEvent(event)
}
if (open) write('\n')
if (result !== undefined) writeFileSync(resultFile, result.endsWith('\n') || result === '' ? result : `${result}\n`)
else if (plain.length > 0) writeFileSync(resultFile, `${plain.join('\n')}\n`)

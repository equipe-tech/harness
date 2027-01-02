import { getOrUndefined, isSome } from 'effect/Option'
import type { Json } from 'effect/Schema'

const Schema = await import('effect/Schema')

const parseUser = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))

export const parseToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('tool_result'),
    tool_use_id: Schema.String,
    content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]),
  }),
)

export type StubFrame = {
  readonly type: 'user' | 'assistant'
  readonly content: ReadonlyArray<Json>
}

const toolUse = Schema.is(Schema.Struct({ type: Schema.Literal('tool_use') }))

const args = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

const texts = (blocks: ReadonlyArray<Json>) =>
  blocks.flatMap((block) => {
    const text = getOrUndefined(parseUser(block))?.text

    return text === undefined ? [] : [text]
  })

const isNote = (text: string) => text.startsWith('RUN NOTE:')

const isPrompt = (text: string) => !isNote(text) && !text.startsWith('<system-reminder>')

const toolResultText = (content: string | ReadonlyArray<Json>) =>
  typeof content === 'string' ? content : texts(content).join('')

export const frameText = (blocks: ReadonlyArray<Json>) => {
  const parts = blocks.flatMap((block) => {
    const result = getOrUndefined(parseToolResult(block))

    return result ? [toolResultText(result.content)] : texts([block])
  })

  return parts.length ? parts.join('\n') : undefined
}

const invitationScript = process.env.STUB_INVITATION_SCRIPT

const invitationNote =
  /^RUN NOTE: Agent request from thread "[^"\n]+" \(request "invitation:[^"\n]+"\), not user input:\n/u

const scriptPrompt = (frame: StubFrame) => {
  if (frame.type !== 'user') {
    return undefined
  }

  return texts(frame.content)
    .map((text) => (invitationScript && invitationNote.test(text) ? invitationScript : text))
    .findLast(isPrompt)
}

const command = (line: string, notes: ReadonlyArray<string>, results: ReadonlyArray<string>) => {
  const separator = line.indexOf(' ')
  const name = line.slice(0, separator)
  const argument = line.slice(separator + 1)

  if (name === 'say') {
    return { text: [argument, ...notes].join('\n') }
  }

  const resolved = argument.replaceAll(
    /"\$result\[(\d+)\]\.(?:(task|attempt)|created\[(\d+)\])"/gu,
    (token, index: string, field: string | undefined, position: string | undefined) => {
      const result = getOrUndefined(args(results[Number(index)]))
      const created: ReadonlyArray<unknown> = Array.isArray(result?.created) ? result.created : []
      const value = field === undefined ? created[Number(position)] : result?.[field]

      return typeof value === 'string' ? JSON.stringify(value) : token
    },
  )

  const input = getOrUndefined(args(resolved))

  if (!input || separator < 1) {
    return { text: ['Invalid script line: ' + line, ...notes].join('\n') }
  }

  return { name, input }
}

const readScript = (history: ReadonlyArray<StubFrame>) => {
  const start = history.findLastIndex((frame) => scriptPrompt(frame) !== undefined)
  const first = history[start]
  const current = history.at(-1)

  if (
    !first ||
    (first !== current && !current?.content.some((block) => isSome(parseToolResult(block))))
  ) {
    return undefined
  }

  const [header, ...lines] = scriptPrompt(first)?.split(/\r?\n/u) ?? []

  return header === 'script' ? { lines, turn: history.slice(start) } : undefined
}

export const scriptStep = (history: ReadonlyArray<StubFrame>) => {
  const script = readScript(history)

  if (!script) {
    return undefined
  }

  const { turn, lines } = script

  if (turn.some((frame) => frame.type === 'assistant' && !frame.content.some(toolUse))) {
    return undefined
  }

  const calls = turn.flatMap((frame) =>
    frame.type === 'assistant' ? frame.content.filter(toolUse) : [],
  )

  const user = turn.flatMap((frame) => (frame.type === 'user' ? frame.content : []))
  const notes = texts(user).filter(isNote)
  const line = lines[calls.length]

  const results = user.flatMap((block) => {
    const tool = getOrUndefined(parseToolResult(block))

    return tool ? [toolResultText(tool.content)] : []
  })

  return line ? command(line, notes, results) : { text: [...results, ...notes].join('\n') || '[]' }
}

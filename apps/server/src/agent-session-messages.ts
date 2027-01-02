import { DateTime, Option, Schema } from 'effect'

export type SessionMessage = {
  readonly role: 'User' | 'Assistant'
  readonly text: string
  readonly at: number
  readonly copy?: true
}

export type SessionConversation = {
  readonly session: string
  readonly title: string
  readonly model: string | null
  readonly messages: ReadonlyArray<SessionMessage>
  readonly omitted: number
}

export type ParsedConversation = SessionConversation | 'Empty' | 'NothingToImport'

export const messageLimit = 200

export const historyByteLimit = 32 * 1024 * 1024

const TextBlock = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
})

export const MessageBlocks = Schema.Array(TextBlock)

const textTypes = new Set(['text', 'input_text', 'output_text'])

const trimBlankLines = (text: string) => text.replace(/^\s*\n/u, '').trimEnd()

export const messageText = (content: string | typeof MessageBlocks.Type | undefined) => {
  if (content === undefined || typeof content === 'string') {
    return trimBlankLines(content ?? '')
  }

  return content
    .filter(({ type }) => type !== undefined && textTypes.has(type))
    .map(({ text }) => trimBlankLines(text ?? ''))
    .filter((text) => text !== '')
    .join('\n')
}

export const messageTime = (timestamp: string | undefined, fallback: number) =>
  Option.fromUndefinedOr(timestamp).pipe(
    Option.flatMap(DateTime.make),
    Option.map(DateTime.toEpochMillis),
    Option.filter((at) => at >= 0),
    Option.getOrElse(() => fallback),
  )

export const messageWindow = () => {
  const recent: Array<SessionMessage> = []
  const view: ReadonlyArray<SessionMessage> = recent
  let first: SessionMessage | undefined
  let count = 0
  let bytes = 0

  const sizeOf = ({ text }: SessionMessage) => text.length * 2

  return {
    recent: view,
    bytes: () => bytes,
    push: (message: SessionMessage) => {
      if (message.role === 'User') {
        first ??= message
      }

      count += 1

      bytes += sizeOf(message)

      recent.push(message)

      const dropped = recent.length > messageLimit ? recent.shift() : undefined

      if (dropped !== undefined && dropped !== first) {
        bytes -= sizeOf(dropped)
      }
    },
    remove: (index: number) => {
      const [removed] = recent.splice(index, 1)

      if (removed === undefined) {
        return
      }

      count -= 1

      bytes -= sizeOf(removed)

      if (removed === first) {
        first = undefined
      }
    },
    kept: () => {
      if (first === undefined) {
        return undefined
      }

      const messages = recent.includes(first)
        ? [...recent]
        : [first, ...recent.slice(-(messageLimit - 1))]

      return { messages, omitted: count - messages.length }
    },
  }
}

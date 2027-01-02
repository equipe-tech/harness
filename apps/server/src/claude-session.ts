import { Option, Schema } from 'effect'

import { MessageBlocks, messageText, messageTime, messageWindow } from './agent-session-messages.ts'
import type { ParsedConversation } from './agent-session-messages.ts'
import { claudePrompt, claudeTitle, requestTitle } from './agent-session-text.ts'

const text = Schema.optional(Schema.String)
const flag = Schema.optional(Schema.Boolean)
const Content = Schema.optional(Schema.Union([Schema.String, MessageBlocks]))

const ClaudeRecord = Schema.Struct({
  type: text,
  timestamp: text,
  cwd: text,
  sessionId: text,
  aiTitle: text,
  customTitle: text,
  isSidechain: flag,
  isMeta: flag,
  isCompactSummary: flag,
  message: Schema.optional(Schema.Struct({ content: Content, model: text })),
  attachment: Schema.optional(
    Schema.Struct({ type: text, prompt: Content, commandMode: text, isMeta: flag }),
  ),
})

type ClaudeRecord = typeof ClaudeRecord.Type

const decode = Schema.decodeUnknownOption(ClaudeRecord)

const syntheticModel = '<synthetic>'

const isHidden = ({ isSidechain, isMeta, isCompactSummary, attachment }: ClaudeRecord) =>
  [isSidechain, isMeta, isCompactSummary, attachment?.isMeta].includes(true)

const roleOf = ({ type, attachment }: ClaudeRecord) => {
  if (type === 'assistant') {
    return 'Assistant'
  }

  const queued =
    type === 'attachment' &&
    attachment?.type === 'queued_command' &&
    attachment.commandMode === 'prompt'

  return type === 'user' || queued ? 'User' : undefined
}

const visibleText = (record: ClaudeRecord, role: 'User' | 'Assistant') => {
  const written = messageText(
    record.type === 'attachment' ? record.attachment?.prompt : record.message?.content,
  )

  return role === 'User' ? claudePrompt(written) : { text: written, titleText: written }
}

const filled = (value: string | undefined) => value?.trim() || undefined

export const claudeSession = (fallback: { readonly session: string; readonly at: number }) => {
  const window = messageWindow()
  const replies = { synthetic: false, model: false }
  let session: string | undefined
  let model: string | undefined
  let title: string | undefined
  let renamed: string | undefined
  let request: string | undefined
  let command: string | undefined

  const readFields = (record: ClaudeRecord) => {
    const written = filled(record.message?.model)

    session = filled(record.sessionId) ?? session

    title = claudeTitle(record.aiTitle) ?? title

    if (record.customTitle !== undefined) {
      renamed = claudeTitle(record.customTitle)
    }

    if (written !== syntheticModel) {
      model = written ?? model
    }
  }

  const readReply = (record: ClaudeRecord) => {
    const kind = filled(record.message?.model) === syntheticModel ? 'synthetic' : 'model'

    replies[kind] = true
  }

  const readMessage = (record: ClaudeRecord) => {
    const role = roleOf(record)

    if (role === undefined) {
      return
    }

    const visible = visibleText(record, role)

    if (visible.text === '') {
      return
    }

    if (role === 'Assistant') {
      readReply(record)
    } else if (request === undefined) {
      request = requestTitle('Claude', visible.titleText)

      command ??= requestTitle('Claude', visible.text)
    }

    window.push({ role, text: visible.text, at: messageTime(record.timestamp, fallback.at) })
  }

  const isConversation = () => {
    const answered = replies.synthetic || replies.model
    const failed = replies.synthetic && !replies.model

    return !failed && (answered || request !== undefined)
  }

  const sessionTitle = () => renamed ?? title ?? request ?? command ?? 'Imported thread'

  return {
    bytes: window.bytes,
    read: (value: unknown) => {
      const record = Option.getOrUndefined(decode(value))

      if (record !== undefined && !isHidden(record)) {
        readFields(record)

        readMessage(record)
      }
    },
    parse: (): ParsedConversation => {
      if (window.recent.length === 0) {
        return 'Empty'
      }

      const kept = window.kept()

      return kept === undefined || !isConversation()
        ? 'NothingToImport'
        : {
            session: session ?? fallback.session,
            title: sessionTitle(),
            model: model ?? null,
            ...kept,
          }
    },
  }
}

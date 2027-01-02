import { Option, Schema } from 'effect'

import { MessageBlocks, messageText, messageTime, messageWindow } from './agent-session-messages.ts'
import type { ParsedConversation } from './agent-session-messages.ts'
import { requestTitle } from './agent-session-text.ts'

const text = Schema.optional(Schema.String)

const HistoryBase = Schema.Struct({ thread_id: Schema.String, end_byte_offset: Schema.Natural })

const CodexRecord = Schema.Struct({
  type: text,
  timestamp: text,
  payload: Schema.optional(
    Schema.Struct({
      id: text,
      session_id: text,
      type: text,
      role: text,
      message: text,
      model: text,
      history_base: Schema.optional(Schema.Unknown),
      content: Schema.optional(MessageBlocks),
      internal_chat_message_metadata_passthrough: Schema.optional(Schema.Unknown),
    }),
  ),
})

type CodexRecord = typeof CodexRecord.Type

type CodexPayload = NonNullable<CodexRecord['payload']>

const decode = Schema.decodeUnknownOption(CodexRecord)
const decodeBase = Schema.decodeUnknownOption(HistoryBase)
const decodeTurn = Schema.decodeUnknownOption(Schema.Struct({ turn_id: Schema.String }))

export type CodexEntry =
  | {
      readonly _tag: 'Meta'
      readonly session: string
      readonly base: typeof HistoryBase.Type | undefined
    }
  | { readonly _tag: 'Model'; readonly model: string }
  | { readonly _tag: 'Prompt'; readonly text: string; readonly at: number }
  | {
      readonly _tag: 'Message'
      readonly role: 'User' | 'Assistant'
      readonly text: string
      readonly turn: string
      readonly at: number
    }

type Tagged<Tag extends CodexEntry['_tag']> = Extract<CodexEntry, { _tag: Tag }>

const turnOf = (metadata: unknown) =>
  Option.match(decodeTurn(metadata), {
    onNone: () => '',
    onSome: ({ turn_id }) => turn_id.trim(),
  })

const messageEntry = (payload: CodexPayload, at: number): CodexEntry | undefined => {
  const { role, content } = payload

  if (payload.type !== 'message' || (role !== 'user' && role !== 'assistant')) {
    return undefined
  }

  return {
    _tag: 'Message',
    role: role === 'user' ? 'User' : 'Assistant',
    text: messageText(content),
    turn: turnOf(payload.internal_chat_message_metadata_passthrough),
    at,
  }
}

type EntryReader = (payload: CodexPayload, at: number) => CodexEntry | undefined

const readers = new Map<string, EntryReader>([
  [
    'session_meta',
    ({ id, session_id, history_base }) => ({
      _tag: 'Meta',
      session: id?.trim() || session_id?.trim() || '',
      base: Option.getOrUndefined(decodeBase(history_base)),
    }),
  ],
  [
    'turn_context',
    ({ model }) => (model?.trim() ? { _tag: 'Model', model: model.trim() } : undefined),
  ],
  [
    'event_msg',
    ({ type, message }, at) =>
      type === 'user_message' && message?.trim()
        ? { _tag: 'Prompt', text: message, at }
        : undefined,
  ],
  ['response_item', messageEntry],
])

export const codexEntry = (value: unknown, fallback: number): CodexEntry | undefined => {
  const record = Option.getOrUndefined(decode(value))

  return record?.type === undefined || record.payload === undefined
    ? undefined
    : readers.get(record.type)?.(record.payload, messageTime(record.timestamp, fallback))
}

const generatedCopies = (entries: ReadonlyArray<CodexEntry>) => {
  const copies = new Set<CodexEntry>()
  let prompts = new Set<string>()
  let users: Array<Tagged<'Message'>> = []

  const finishTurn = () => {
    const turns = new Set(
      users.filter((entry) => prompts.has(entry.text.trim())).map(({ turn }) => turn),
    )

    for (const entry of users) {
      if (turns.has(entry.turn)) {
        copies.add(entry)
      }
    }

    prompts = new Set()

    users = []
  }

  for (const entry of entries) {
    if (entry._tag === 'Prompt') {
      prompts.add(entry.text.trim())
    } else if (entry._tag === 'Message' && entry.role === 'Assistant') {
      finishTurn()
    } else if (entry._tag === 'Message' && entry.turn !== '' && entry.text !== '') {
      users.push(entry)
    }
  }

  finishTurn()

  return copies
}

const conversation = (entries: ReadonlyArray<CodexEntry>) => {
  const window = messageWindow()
  const copies = generatedCopies(entries)
  let title: string | undefined

  const matching = (written: string, copy: boolean) => {
    for (let index = window.recent.length - 1; index >= 0; index -= 1) {
      const message = window.recent[index]

      if (message?.role !== 'User') {
        return -1
      }

      if ((message.copy === true) === copy && message.text.trim() === written.trim()) {
        return index
      }
    }

    return -1
  }

  const push = (message: Parameters<typeof window.push>[0]) => {
    if (message.role === 'User') {
      title ??= requestTitle('Codex', message.text)
    }

    window.push(message)
  }

  const readPrompt = ({ text: written, at }: Tagged<'Prompt'>) => {
    const copy = matching(written, true)

    if (copy !== -1) {
      window.remove(copy)
    }

    push({ role: 'User', text: written, at })
  }

  const readMessage = (entry: Tagged<'Message'>) => {
    const { role, text: written, at } = entry

    if (written === '') {
      return
    }

    if (role === 'Assistant') {
      push({ role, text: written, at })
    } else if (!copies.has(entry) && matching(written, false) === -1) {
      push({ role, text: written, at, copy: true })
    }
  }

  for (const entry of entries) {
    if (entry._tag === 'Prompt') {
      readPrompt(entry)
    } else if (entry._tag === 'Message') {
      readMessage(entry)
    }
  }

  return { window, title }
}

export const historyBase = (entries: ReadonlyArray<CodexEntry>) =>
  entries.find((entry) => entry._tag === 'Meta')?.base

export const parseCodexSession = (
  entries: ReadonlyArray<CodexEntry>,
  savedTitles: ReadonlyMap<string, string>,
): ParsedConversation => {
  const { window, title } = conversation(entries)

  if (window.recent.length === 0) {
    return 'Empty'
  }

  const session = entries.find((entry) => entry._tag === 'Meta' && entry.session !== '')
  const kept = window.kept()

  if (session?._tag !== 'Meta' || kept === undefined) {
    return 'NothingToImport'
  }

  return {
    session: session.session,
    title: savedTitles.get(session.session) ?? title ?? 'Imported thread',
    model: entries.findLast((entry) => entry._tag === 'Model')?.model ?? null,
    ...kept,
  }
}

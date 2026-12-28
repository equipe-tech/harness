import { Function } from 'effect'

import type { ModelMessage } from './thread-projections.ts'

export type Messages = ReadonlyArray<ModelMessage>

type MessageBatches = { readonly earlier: Messages; readonly recent: Messages }

const messageBatches = new WeakMap<Messages, MessageBatches>()

export const requestMessageBatches = (messages: Messages) => messageBatches.get(messages)

export const detachMessageBatches = (messages: Messages) => {
  messageBatches.delete(messages)
}

export const joinedMessages = (earlier: Messages, recent: Messages) => {
  const messages = earlier.concat(recent)

  messageBatches.set(messages, { earlier, recent })

  return messages
}

const inheritedPrefixes = new WeakMap<Messages, MessageBatches>()

export const joinInherited = (inherited: Messages, own: Messages) => {
  const batches = requestMessageBatches(own)

  if (!batches) {
    return joinedMessages(inherited, own)
  }

  const known = inheritedPrefixes.get(batches.earlier)

  if (known?.earlier === inherited) {
    return joinedMessages(known.recent, batches.recent)
  }

  const prefix = inherited.concat(batches.earlier)

  inheritedPrefixes.set(batches.earlier, { earlier: inherited, recent: prefix })

  return joinedMessages(prefix, batches.recent)
}

const insertedNotes = (
  messages: Messages,
  notes: ReadonlyMap<number, string>,
  offset: number,
): Messages => {
  const result: Array<ModelMessage> = []

  for (const [index, message] of messages.entries()) {
    const text = notes.get(index + offset)

    if (text) {
      result.push({ _tag: 'RunNote', text, memory: true })
    }

    result.push(message)
  }

  return result
}

const rememberedPrefix = Function.memoize((messages: Messages) => {
  let last: { key: string; result: Messages } | undefined

  return (notes: ReadonlyMap<number, string>) => {
    const prefix = Array.from(notes).filter(([index]) => index < messages.length)

    if (!prefix.length) {
      return messages
    }

    const key = JSON.stringify(prefix)

    if (last?.key !== key) {
      last = { key, result: insertedNotes(messages, notes, 0) }
    }

    return last.result
  }
})

export const withMemoryNotes = (messages: Messages, notes: ReadonlyMap<number, string>) => {
  if (!notes.size) {
    return messages
  }

  const batches = requestMessageBatches(messages)

  return batches
    ? joinedMessages(
        rememberedPrefix(batches.earlier)(notes),
        insertedNotes(batches.recent, notes, batches.earlier.length),
      )
    : insertedNotes(messages, notes, 0)
}

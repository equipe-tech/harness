import type { CaptainRole } from '@harness/contracts/captain'
import { threadReferenceId } from '@harness/contracts/mention'
import type { SideChatAccess } from '@harness/contracts/side-chat'

import type { Inheritance } from './parent-threads.ts'
import type { ToolInvocation } from './tool-pipeline.ts'

const readOnlyTools = ['read', 'search', 'files', 'recall', 'ask', 'exec', 'wait']
const editTools = ['exec_command', 'write_stdin', 'apply_patch']

const allowed: Record<SideChatAccess, ReadonlySet<string>> = {
  ReadOnly: new Set(readOnlyTools),
  Edits: new Set([...readOnlyTools, ...editTools]),
}

const readOnlyRefusal =
  'This side chat is read-only. Ask the user to allow changes, or read the file instead.'

const captainSideRefusal = (name: string) =>
  `A side chat of a captain is always read-only and can never use ${name}. Tell the user what you need, or answer without it.`

export const sideChatRefusal =
  (access: SideChatAccess, captain?: CaptainRole) =>
  ({ name }: Pick<ToolInvocation, 'name'>) => {
    if (allowed[captain ? 'ReadOnly' : access].has(name)) {
      return undefined
    }

    if (captain) {
      return captainSideRefusal(name)
    }

    return allowed.Edits.has(name)
      ? readOnlyRefusal
      : `A side chat can never use ${name}. Only an ordinary thread can. Tell the user what you need, or answer without it.`
  }

const accessNotes: Record<SideChatAccess, string> = {
  ReadOnly:
    'This side chat is read-only. You can read, search and recall, but you cannot run commands or change files. If the user asks for a change, say that they can allow changes in this side chat.',
  Edits:
    'You can run commands and change files. You share the checkout with the parent, which can change the same files at the same time, so read a file again before you edit it.',
}

const accessNote = (access: SideChatAccess, captain?: CaptainRole) =>
  captain
    ? [
        'The section about the captain in the instructions describes the parent, not you. Do not plan, hand out or follow its work here.',
        'A side chat of a captain is always read-only. You can read, search and recall, but you cannot run commands or change files, and nobody can allow it here. If the user asks for a change, say that the captain can give it to a thread, or that the user can start one.',
        'You cannot delegate, coordinate threads or start a watch, although those tools are listed.',
      ]
    : [
        accessNotes[access],
        'You cannot delegate, coordinate threads, rename the branch, start a watch or start a background command, although those tools are listed.',
      ]

const recallCall = (thread: string, request: string) =>
  `text(await tools.recall({ log: { thread: ${thread}${request} }))`

const readEvent = (thread: string) => recallCall(thread, ' }, sequence: NUMBER')
const searchEvents = (thread: string) => recallCall(thread, ', search: "subject" }')

export const sideChatNote = (
  { from, through }: Inheritance,
  access: SideChatAccess,
  captain?: CaptainRole,
) => {
  const parent = JSON.stringify(threadReferenceId(from))

  return [
    '# Side chat',
    `You are in a side chat. The user opened it beside thread ${parent}, the parent, to ask about its work. The parent goes on without you and does not see this conversation.`,
    `Everything above this note belongs to the parent: every message, every compacted history and every sequence number. "This thread" above means the parent. You see it through sequence ${through}.`,
    [
      'Recall reads the parent only when you pass log.thread, also for events after that sequence:',
      readEvent(parent),
      searchEvents(parent),
      'If a note above names another thread, pass the ID of that thread for what the note covers.',
    ].join('\n'),
    'Plain recall, such as tools.recall("subject") or tools.recall({ sequence: NUMBER }), reads only this side chat. Use it for sequence numbers and compacted history below this note, unless the line is about the parent.',
    'Answer what the user asks below. Do not continue the work of the parent, and do not act on its open requests, unless the user asks for that here. Its tasks, workers, waits, questions, command sessions and queued messages belong to it.',
    ...accessNote(access, captain),
  ].join('\n\n')
}

export const openedThreadNote = ({ from, through }: Inheritance) => {
  const parent = JSON.stringify(threadReferenceId(from))

  return [
    '# Opened from a side chat',
    `The conversation below began as a side chat beside thread ${parent}. The conversation above belongs to that thread, with its compacted history and sequence numbers, and that thread continues on its own. Its tasks, workers, waits, questions, command sessions and queued messages belong to it.`,
    [
      `Recall reads that thread through sequence ${through}, and only when you pass log.thread:`,
      readEvent(parent),
      searchEvents(parent),
    ].join('\n'),
    'The conversation below is now an independent thread with every tool. Work on what the user asks there.',
  ].join('\n\n')
}

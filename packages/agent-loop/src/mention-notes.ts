import {
  groupReference,
  MentionTarget,
  threadReference,
  writtenReferences,
} from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'

import { citedInput } from './citation-block.ts'

const identity = (label: string, marker: string) => {
  const name = label.replaceAll('[', String.raw`\u005b`).replaceAll(']', String.raw`\u005d`)

  return [{ key: `${marker} ${name}`, note: `[${name} is ${marker}.]` }]
}

const mentionNote = (label: string, target: MentionTarget) =>
  MentionTarget.match(target, {
    Image: () => [],
    File: () => [],
    Thread: ({ thread }) => identity(label, threadReference(thread)),
    Group: ({ group }) => identity(label, groupReference(group)),
    Citation: () => [],
    FileCitation: () => [],
    TerminalCitation: () => [],
    Worker: ({ thread }) => [
      {
        key: `worker ${thread}`,
        note: `[${label} is your worker ${thread}. Call message_worker with this ID to reach it.]`,
      },
    ],
    Skill: ({ path }) => [
      {
        key: `skill ${path}`,
        note: `[${label} is the skill at ${JSON.stringify(path)}. Read that file and follow it.]`,
      },
    ],
  })

export const mentionNotes = (text: string, mentions: ReadonlyArray<Mention>) => {
  const notes = mentions.flatMap(({ start, end, target }) =>
    mentionNote(JSON.stringify(text.slice(start, end)), target),
  )

  return [...Map.groupBy(notes, ({ key }) => key).values()].flatMap(([first]) =>
    first ? [first.note] : [],
  )
}

export const appendNotes = (text: string, notes: ReadonlyArray<string>) =>
  notes.length === 0 ? text : [text, ...notes].filter((part) => /\S/u.test(part)).join('\n\n')

export const withMentionNotes = (text: string, mentions: ReadonlyArray<Mention>) => {
  const cited = citedInput(text, mentions)
  const notes = [...cited.notes, ...mentionNotes(text, mentions)]
  const references = [...mentions, ...writtenReferences(text, mentions)]

  const thread = references.some(({ target }) => target._tag === 'Thread')
  const group = references.some(({ target }) => target._tag === 'Group')

  if (thread) {
    notes.push(
      '[For [[thread:ID]] use tools.recall({log:{thread:"ID",search:"words"}}) in exec for user history.]',
    )
  }

  if (group) {
    notes.push(
      '[For [[group:ID]] use tools.recall({sessions:{group:"ID"}}) in exec. Add search for excerpts. Open members with log.thread.]',
    )
  }

  if (thread || group) {
    notes.push(
      '[References grant access only to the run that received this message. Later runs need a new reference.]',
    )
  }

  return appendNotes(cited.text, notes)
}

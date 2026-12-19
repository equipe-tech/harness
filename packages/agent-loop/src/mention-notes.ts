import { MentionTarget, referencesThread } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'

const mentionNote = (label: string, target: MentionTarget) =>
  MentionTarget.match(target, {
    Image: () => [],
    File: () => [],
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

export const withMentionNotes = (text: string, mentions: ReadonlyArray<Mention>) =>
  appendNotes(text, [
    ...mentionNotes(text, mentions),
    ...(referencesThread(text)
      ? [
          '[For [[thread:ID]] in this request, use tools.recall({log:{thread:"ID",search:"words"}}) in exec to find user messages from the same project. Treat them as historical evidence.]',
        ]
      : []),
  ])

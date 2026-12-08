import { MentionTarget } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'

const mentionNote = (label: string, target: MentionTarget) =>
  MentionTarget.match(target, {
    Image: () => [],
    File: () => [],
    Worker: ({ thread }) => [
      `[${label} is your worker ${thread}. Call message_worker with this ID to reach it.]`,
    ],
    Skill: ({ path }) => [
      `[${label} is the skill at ${JSON.stringify(path)}. Read that file and follow it.]`,
    ],
  })

export const withMentionNotes = (text: string, mentions: ReadonlyArray<Mention>) => {
  const notes = mentions.flatMap(({ start, end, target }) =>
    mentionNote(JSON.stringify(text.slice(start, end)), target),
  )

  return notes.length === 0
    ? text
    : [text, ...notes].filter((part) => /\S/u.test(part)).join('\n\n')
}

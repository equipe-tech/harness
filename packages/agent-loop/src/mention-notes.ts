import { MentionTarget } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'

const workerThreads = (target: MentionTarget) =>
  MentionTarget.match(target, {
    Image: () => [],
    File: () => [],
    Worker: ({ thread }) => [thread],
  })

const mentionNotes = (text: string, mentions: ReadonlyArray<Mention>) => {
  const references = mentions.flatMap(({ start, end, target }) =>
    workerThreads(target).map((thread) => ({
      thread,
      label: JSON.stringify(text.slice(start, end)),
    })),
  )

  return [...Map.groupBy(references, ({ thread }) => thread).values()].flatMap(([first]) =>
    first
      ? [
          `[${first.label} is your worker ${first.thread}. Call message_worker with this ID to reach it.]`,
        ]
      : [],
  )
}

export const withMentionNotes = (text: string, mentions: ReadonlyArray<Mention>) => {
  const notes = mentionNotes(text, mentions)

  return notes.length === 0
    ? text
    : [text, ...notes].filter((part) => /\S/u.test(part)).join('\n\n')
}

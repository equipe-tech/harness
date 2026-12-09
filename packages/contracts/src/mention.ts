import { Effect, Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { AttachmentId } from './input-attachment.ts'
import type { InputAttachment } from './input-attachment.ts'

export const MentionTarget = Schema.TaggedUnion({
  Image: { attachmentId: AttachmentId },
  File: { path: Schema.NonEmptyString },
  Worker: { thread: ThreadId },
})

export type MentionTarget = typeof MentionTarget.Type

export const Mention = Schema.Struct({
  start: Schema.Natural,
  end: Schema.Natural,
  target: MentionTarget,
})

export type Mention = typeof Mention.Type

export const Mentions = Schema.Array(Mention).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
)

export const sameMentions = Schema.toEquivalence(Schema.Array(Mention))

const splitsPair = (text: string, offset: number) =>
  offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xff_ff

const lineBreaks = /[\n\r\u2028\u2029]+/gu

export const workerMentionLabel = (title: string) => `@${title.replaceAll(lineBreaks, ' ').trim()}`

const relativePath = (path: string) => !path.startsWith('/') && !path.split('/').includes('..')

const labelFits = (
  target: MentionTarget,
  label: string,
  attachments: ReadonlyArray<Pick<InputAttachment, 'id' | 'name'>>,
) =>
  MentionTarget.match(target, {
    Image: ({ attachmentId }) =>
      attachments.some(({ id, name }) => id === attachmentId && name === label),
    File: ({ path }) => relativePath(path) && label === `@${path}`,
    Worker: () => /^@\S/u.test(label) && label.search(lineBreaks) === -1,
  })

export const mentionsFit = (
  text: string,
  mentions: ReadonlyArray<Mention>,
  attachments: ReadonlyArray<Pick<InputAttachment, 'id' | 'name'>>,
) =>
  mentions.every(
    ({ start, end, target }, index) =>
      start < end &&
      end <= text.length &&
      start >= (mentions[index - 1]?.end ?? 0) &&
      !splitsPair(text, start) &&
      !splitsPair(text, end) &&
      labelFits(target, text.slice(start, end), attachments),
  )

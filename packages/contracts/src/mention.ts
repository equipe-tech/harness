import { Effect, Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { AttachmentId } from './input-attachment.ts'
import type { InputAttachment } from './input-attachment.ts'

export const SkillSource = Schema.Literals(['Project', 'Personal'])

export type SkillSource = typeof SkillSource.Type

export const SkillName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
)

const skill = { name: SkillName, source: SkillSource }

const targets = {
  Image: { attachmentId: AttachmentId },
  File: { path: Schema.NonEmptyString },
  Worker: { thread: ThreadId },
}

const SubmittedMentionTarget = Schema.TaggedUnion({ ...targets, Skill: skill })

export const MentionTarget = Schema.TaggedUnion({
  ...targets,
  Skill: { ...skill, path: Schema.NonEmptyString },
})

export type MentionTarget = typeof MentionTarget.Type

const range = { start: Schema.Natural, end: Schema.Natural }

export const SubmittedMention = Schema.Struct({ ...range, target: SubmittedMentionTarget })

export type SubmittedMention = typeof SubmittedMention.Type

export const Mention = Schema.Struct({ ...range, target: MentionTarget })

export type Mention = typeof Mention.Type

export const Mentions = Schema.Array(Mention).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
)

export const sameMentions = Schema.toEquivalence(Schema.Array(SubmittedMention))

const splitsPair = (text: string, offset: number) =>
  offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xff_ff

export const threadReferenceId = (id: ThreadId) => encodeURIComponent(id.toWellFormed())

export const threadReference = (id: ThreadId) => `[[thread:${threadReferenceId(id)}]]`

export const referencesThread = (text: string) =>
  text.includes('[[thread:') && /\[\[thread:[a-zA-Z0-9_~.!%*'()-]+\]\]/u.test(text)

const lineBreaks = /[\n\r\u2028\u2029]+/gu

export const workerMentionLabel = (title: string) => `@${title.replaceAll(lineBreaks, ' ').trim()}`

const relativePath = (path: string) => !path.startsWith('/') && !path.split('/').includes('..')

const labelFits = (
  target: SubmittedMention['target'],
  label: string,
  attachments: ReadonlyArray<Pick<InputAttachment, 'id' | 'name'>>,
) =>
  SubmittedMentionTarget.match(target, {
    Image: ({ attachmentId }) =>
      attachments.some(({ id, name }) => id === attachmentId && name === label),
    File: ({ path }) => relativePath(path) && label === `@${path}`,
    Worker: () => /^@\S/u.test(label) && label.search(lineBreaks) === -1,
    Skill: ({ name }) => label === `/${name}`,
  })

export const mentionsFit = (
  text: string,
  mentions: ReadonlyArray<SubmittedMention>,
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

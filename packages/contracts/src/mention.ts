import { Effect, Option, Schema } from 'effect'

import {
  AssistantCitation,
  citationCountLimit,
  isCitationLabel,
  splitsPair,
} from './assistant-citation.ts'
import { ThreadGroup } from './coordination.ts'
import { ThreadId } from './ids.ts'
import { AttachmentId } from './input-attachment.ts'
import type { InputAttachment } from './input-attachment.ts'
import { FileCitation, isSourceLabel, TerminalCitation } from './source-citation.ts'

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
  Thread: { thread: ThreadId },
  Group: { group: ThreadGroup.fields.id },
  Citation: { citation: AssistantCitation },
  FileCitation: { citation: FileCitation },
  TerminalCitation: { citation: TerminalCitation },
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

const referenceId = (id: string) => encodeURIComponent(id.toWellFormed())

export const threadReferenceId = (id: ThreadId) => referenceId(id)

export const threadReference = (id: ThreadId) => `[[thread:${threadReferenceId(id)}]]`

export const groupReference = (id: string) => `[[group:${referenceId(id)}]]`

const referencePattern = /\[\[(thread|group):([a-zA-Z0-9_~.!%*'()-]+)\]\]/gu

const decodeReferenceId = Schema.decodeOption(Schema.StringFromUriComponent)

export const writtenReferences = (
  text: string,
  mentions: ReadonlyArray<Pick<Mention, 'start' | 'end'>> = [],
) =>
  text.includes('[[')
    ? text
        .matchAll(referencePattern)
        .flatMap(({ 0: marker, 1: kind, 2: encoded = '', index: start }) => {
          const id = Option.getOrUndefined(decodeReferenceId(encoded))
          const end = start + marker.length

          if (
            id === undefined ||
            mentions.some((mention) => mention.start < end && start < mention.end)
          ) {
            return []
          }

          return [
            {
              start,
              end,
              target:
                kind === 'thread'
                  ? { _tag: 'Thread' as const, thread: ThreadId.make(id) }
                  : { _tag: 'Group' as const, group: id },
            },
          ]
        })
        .toArray()
    : []

const lineBreaks = /[\n\r\u2028\u2029]+/gu

export const namedMentionLabel = (name: string) =>
  `@${name
    .replaceAll(lineBreaks, ' ')
    .replaceAll(/\[{2,}/gu, '[')
    .trim()}`

const namesTarget = (label: string) => /^@\S/u.test(label) && label.search(lineBreaks) === -1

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
    Worker: () => namesTarget(label),
    Thread: () => namesTarget(label),
    Group: () => namesTarget(label),
    Citation: () => isCitationLabel(label),
    FileCitation: () => isSourceLabel(label),
    TerminalCitation: () => isSourceLabel(label),
    Skill: ({ name }) => label === `/${name}`,
  })

const citationTags = new Set<SubmittedMention['target']['_tag']>([
  'Citation',
  'FileCitation',
  'TerminalCitation',
])

export const mentionsFit = (
  text: string,
  mentions: ReadonlyArray<SubmittedMention>,
  attachments: ReadonlyArray<Pick<InputAttachment, 'id' | 'name'>>,
) =>
  mentions.filter(({ target }) => citationTags.has(target._tag)).length <= citationCountLimit &&
  mentions.every(
    ({ start, end, target }, index) =>
      start < end &&
      end <= text.length &&
      start >= (mentions[index - 1]?.end ?? 0) &&
      !splitsPair(text, start) &&
      !splitsPair(text, end) &&
      labelFits(target, text.slice(start, end), attachments),
  )

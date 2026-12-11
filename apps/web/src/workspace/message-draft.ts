import { ThreadId } from '@harness/contracts/ids'
import { SkillSource } from '@harness/contracts/mention'
import { ProviderName } from '@harness/contracts/provider-account'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { PickedImage } from './attachment-draft.ts'

export const ChipTarget = UiSchema.TaggedEnum({
  Image: PickedImage.fields,
  File: { path: Schema.NonEmptyString },
  Worker: { thread: ThreadId, provider: ProviderName },
  Skill: { name: Schema.NonEmptyString, source: SkillSource },
})

export type ChipTarget = typeof ChipTarget.Type

const DraftMention = Schema.Struct({
  start: Schema.Int,
  end: Schema.Int,
  target: ChipTarget,
})

export const MessageDraft = Schema.Struct({
  text: Schema.String,
  mentions: Schema.Array(DraftMention),
})

export type MessageDraft = typeof MessageDraft.Type

export const emptyMessage: MessageDraft = { text: '', mentions: [] }

export const sameMessage = Schema.toEquivalence(MessageDraft)

const lengthLimit = threadInputLength.toLocaleString('en-US')

const lengthNotice = `Messages are limited to ${lengthLimit} characters. Text beyond that is not added.`

export const withLengthNotice = (notice: string | undefined, { text }: MessageDraft) => {
  if (text.length < threadInputLength) {
    return notice
  }

  return notice === undefined ? lengthNotice : `${notice} ${lengthNotice}`
}

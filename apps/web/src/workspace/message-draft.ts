import { AssistantCitation } from '@harness/contracts/assistant-citation'
import { ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { SkillSource } from '@harness/contracts/mention'
import { ProviderName } from '@harness/contracts/provider-account'
import { FileCitation, TerminalCitation } from '@harness/contracts/source-citation'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { lengthNotice, PickedImage } from './attachment-draft.ts'
import { withoutTargets } from './demoted-chips.ts'

export const ChipTarget = UiSchema.TaggedEnum({
  Image: PickedImage.fields,
  File: { path: Schema.NonEmptyString },
  Worker: { thread: ThreadId, provider: ProviderName },
  Thread: { thread: ThreadId },
  Group: { group: ThreadGroup.fields.id },
  Citation: { citation: AssistantCitation },
  FileCitation: { citation: FileCitation },
  TerminalCitation: { citation: TerminalCitation },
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

export const unsavedMessage =
  'Message not sent. Free up browser storage or allow site data, then try again.'

export const emptyMessage: MessageDraft = { text: '', mentions: [] }

const isFile = ChipTarget.is('File')

const isProjectScoped = ChipTarget.isAnyOf(['File', 'Thread', 'Group'])

export const withoutFileChips = (message: MessageDraft) => withoutTargets(message, isFile)

export const withoutProjectChips = (message: MessageDraft) =>
  withoutTargets(message, isProjectScoped)

export const sameMessage = Schema.toEquivalence(MessageDraft)

export const withLengthNotice = (notice: string | undefined, { text }: MessageDraft) => {
  if (text.length < threadInputLength) {
    return notice
  }

  return notice === undefined ? lengthNotice : `${notice} ${lengthNotice}`
}

import { Schema } from 'effect'

import { Checkout } from './checkout.ts'
import { ThreadGroup } from './coordination.ts'
import { GitHubRemote } from './github-links.ts'
import { InputId, ThreadId, ToolCallId } from './ids.ts'
import { attachmentCountLimit, AttachmentId } from './input-attachment.ts'
import { SubmittedMention } from './mention.ts'
import { QuestionReply } from './question.ts'

export const threadInputLength = 10_000

export const hasInputContent = (text: string, attachmentCount: number) =>
  /\S/u.test(text) || attachmentCount > 0

const missingContent = { path: ['text'], issue: 'Provide text or at least one attachment.' }

export const inputContent = Schema.makeFilter(
  ({
    text,
    attachmentIds,
  }: {
    readonly text: string
    readonly attachmentIds?: ReadonlyArray<AttachmentId>
  }) => hasInputContent(text, attachmentIds?.length ?? 0) || missingContent,
)

type ContinuableInput = {
  readonly text: string
  readonly attachmentIds?: ReadonlyArray<AttachmentId>
  readonly mentions?: ReadonlyArray<unknown>
  readonly answer?: unknown
  readonly continuation?: true
}

const isBlankContinuation = ({
  text,
  attachmentIds = [],
  mentions = [],
  answer,
}: ContinuableInput) =>
  text === '' && attachmentIds.length === 0 && mentions.length === 0 && answer === undefined

const continuationContent = Schema.makeFilter((input: ContinuableInput) =>
  input.continuation === true
    ? isBlankContinuation(input) || {
        path: ['continuation'],
        issue: 'A continuation carries no text, attachments, mentions, or answer.',
      }
    : hasInputContent(input.text, input.attachmentIds?.length ?? 0) || missingContent,
)

export const SubmitThreadInput = Schema.Struct({
  id: ThreadId,
  inputId: InputId.check(Schema.isMaxLength(100)),
  text: Schema.String.check(Schema.isMaxLength(threadInputLength)),
  attachmentIds: Schema.optionalKey(
    Schema.Array(AttachmentId).check(Schema.isMaxLength(attachmentCountLimit)),
  ),
  mentions: Schema.optionalKey(Schema.Array(SubmittedMention)),
  answer: Schema.optionalKey(Schema.Struct({ toolCallId: ToolCallId, reply: QuestionReply })),
  continuation: Schema.optionalKey(Schema.Literal(true)),
  steers: Schema.optionalKey(Schema.Literal(true)),
}).check(continuationContent)

export type SubmitThreadInput = typeof SubmitThreadInput.Type

export const CreateThread = Schema.Struct({
  background: Schema.optionalKey(Schema.Literal(true)),
  inputId: SubmitThreadInput.fields.inputId,
  text: SubmitThreadInput.fields.text,
  attachmentIds: SubmitThreadInput.fields.attachmentIds,
  mentions: SubmitThreadInput.fields.mentions,
  project: Schema.NonEmptyString,
  remoteProject: Schema.optionalKey(GitHubRemote),
  group: Schema.optionalKey(ThreadGroup.fields.id),
  checkout: Checkout,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
  account: Schema.optionalKey(Schema.NonEmptyString),
}).check(inputContent)

export type CreateThread = typeof CreateThread.Type

export const CreateThreadInGroup = Schema.Struct({
  ...CreateThread.fields,
  group: ThreadGroup.fields.id,
}).check(inputContent)

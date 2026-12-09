import { Schema } from 'effect'

import { InputId, ThreadId, ToolCallId } from './ids.ts'
import { attachmentCountLimit, AttachmentId } from './input-attachment.ts'
import { SubmittedMention } from './mention.ts'
import { QuestionReply } from './question.ts'

export const threadInputLength = 10_000

export const hasInputContent = (text: string, attachmentCount: number) =>
  /\S/u.test(text) || attachmentCount > 0

export const inputContent = Schema.makeFilter(
  ({
    text,
    attachmentIds,
  }: {
    readonly text: string
    readonly attachmentIds?: ReadonlyArray<AttachmentId>
  }) =>
    hasInputContent(text, attachmentIds?.length ?? 0) || {
      path: ['text'],
      issue: 'Provide text or at least one attachment.',
    },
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
}).check(inputContent)

export type SubmitThreadInput = typeof SubmitThreadInput.Type

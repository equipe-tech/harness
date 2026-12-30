import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { QuestionReply, Questions, replyText } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Command } from 'effect/ui'

import { workspaceCall } from '../services/WorkspaceClient.ts'

export class AnswerThreadQuestion extends Command.Service<AnswerThreadQuestion>()(
  'workspace/AnswerThreadQuestion',
  {
    args: {
      id: ThreadId,
      inputId: InputId,
      toolCallId: ToolCallId,
      questions: Questions,
      reply: QuestionReply,
    },
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) =>
        ({ id, inputId, toolCallId, questions, reply }) =>
          client.SubmitThreadInput({
            id,
            inputId,
            text: replyText(questions, reply),
            answer: { toolCallId, reply },
          }),
    ),
  )
}

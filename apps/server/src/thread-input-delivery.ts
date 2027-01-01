import type { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { InputRejection, Submission } from '@harness/agent-loop/thread-input'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

import { resolveSkillMentions } from './skills.ts'
import { attachmentRejection } from './thread-attachments.ts'
import { ownerError } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'

export const invalidInput = () => Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))

const rejectInput = <A>(submission: Effect.Effect<A, ThreadStoreError | InputRejection>) =>
  submission.pipe(
    Effect.catchTags({
      InputIdConflict: invalidInput,
      AnswerRejected: ({ reason }) => {
        if (reason === 'TeamProposalChanged') {
          return Effect.fail(new WorkspaceError({ reason }))
        }

        return reason === 'TeamPlanningUnavailable'
          ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
          : invalidInput()
      },
      InvalidMentions: invalidInput,
      ContinuationRejected: invalidInput,
      DeferredInputRefused: ({ reason }) =>
        reason === 'DeliveryChanged'
          ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
          : invalidInput(),
      AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
    }),
  )

export const inputMentions = (
  fs: FileSystem.FileSystem,
  home: string,
  { cwd }: Pick<SavedThread, 'cwd'>,
  request: SubmitThreadInput,
  mentions: ReadonlyArray<Mention> | undefined,
) =>
  mentions === undefined
    ? resolveSkillMentions(fs, cwd, home, request.mentions ?? [])
    : Effect.succeed(mentions)

export const submitInput = (
  loop: AgentLoop['Service'],
  request: SubmitThreadInput,
  {
    account,
    mentions,
    model,
    deferred,
  }: {
    readonly account: string | undefined
    readonly mentions: ReadonlyArray<Mention>
    readonly model: string | undefined
    readonly deferred?: Submission['deferred']
  },
) =>
  rejectInput(
    request.continuation === true
      ? loop.requestContinuation(request.id, request.inputId, model)
      : loop.submit(
          request.id,
          request.text,
          'Interrupt',
          request.inputId,
          request.attachmentIds,
          account,
          request.answer,
          mentions,
          undefined,
          undefined,
          deferred,
        ),
  )

export const makeSteering =
  (owners: ReadonlyMap<ThreadId, RunOwner>, fs: FileSystem.FileSystem, home: string) =>
  (
    thread: Pick<SavedThread, 'cwd'>,
    request: SubmitThreadInput,
    mentions: ReadonlyArray<Mention> | undefined,
    deferred?: Submission['deferred'],
  ) =>
    Effect.gen(function* () {
      const steer = owners.get(request.id)?.steer

      if (steer === undefined) {
        return Option.none<InputId>()
      }

      return yield* rejectInput(
        steer({
          text: request.text,
          delivery: 'Interrupt',
          inputId: request.inputId,
          attachmentIds: request.attachmentIds ?? [],
          mentions: yield* inputMentions(fs, home, thread, request, mentions),
          account: undefined,
          deferred,
        }),
      ).pipe(Effect.mapError(ownerError))
    })

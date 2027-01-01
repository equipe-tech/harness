import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSessionState } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { CommandError } from './terminal-output.ts'

type Session = Pick<ThreadSessionState, 'pendingQuestion'>

export const teamQuestionPlace = 'in the web or desktop app: harness open'

export const refuseTeamReply = ({ pendingQuestion }: Session) =>
  pendingQuestion?.team === undefined
    ? Effect.void
    : Effect.fail(
        new CommandError({ message: `Respond to the pending team question ${teamQuestionPlace}` }),
      )

export const explainTeamRefusal =
  <ReadError>(session: Effect.Effect<Session, ReadError>) =>
  <A, E>(submission: Effect.Effect<A, E>) =>
    submission.pipe(
      Effect.tapError((error) =>
        error instanceof WorkspaceError && error.reason === 'InvalidInput'
          ? session.pipe(
              Effect.orElseSucceed((): Session => ({})),
              Effect.flatMap(refuseTeamReply),
            )
          : Effect.void,
      ),
    )

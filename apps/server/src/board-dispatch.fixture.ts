import type { BoardInvite } from '@harness/contracts/board'
import { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { tagged } from './scenario.test-utils.ts'
import { approvedBoard } from './team-board.fixture.ts'

export const reviewer = RunId.make('resume-review')

export const opened = Effect.gen(function* () {
  const room = yield* approvedBoard
  const { board, plan, asSource, target } = room
  const { objective } = room.opened
  const identity = plan('dispatch')
  const args: BoardInvite = { members: [target] }
  const invite = asSource(board.invitePeer(identity, args, true))

  return { ...room, objective, identity, invite, args }
})

export const dispatched = Effect.gen(function* () {
  const room = yield* opened
  const { source, store, objective, invite } = room
  const { reservation: saved } = yield* invite

  const intent = yield* Effect.fromNullishOr(
    tagged(yield* store.read(source), 'ThreadRequested')[0],
  )

  const receipt = {
    _tag: 'InputQueued',
    inputId: saved.inputId,
    text: intent.text,
    delivery: 'FollowUp',
    mentions: [],
    attachments: [],
    origin: { kind: 'Request', request: saved.inputId, invitation: objective, thread: source },
  } as const

  const accepted = { _tag: 'InputAccepted', inputId: saved.inputId, runId: reviewer } as const

  return { ...room, intent, saved, receipt, accepted }
})

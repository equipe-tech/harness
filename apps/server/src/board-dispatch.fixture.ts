import { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { tagged } from './scenario.test-utils.ts'
import { directedBoard, goal } from './team-board.fixture.ts'

export const reviewer = RunId.make('resume-review')

export const opened = Effect.gen(function* () {
  const room = yield* directedBoard
  const { board, direction, plan, asSource, target } = room
  const { objective } = yield* asSource(board.open(plan('open'), goal, direction))
  const identity = plan('dispatch')
  const args = { member: target, revision: 1 }
  const invite = asSource(board.invitePeer(identity, args, true))

  return { ...room, objective, identity, invite, args }
})

export const dispatched = Effect.gen(function* () {
  const room = yield* opened
  const { source, store, objective, invite } = room
  const { receipt: saved } = yield* invite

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

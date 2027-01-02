import type { StopTeam as StopRequest } from '@harness/contracts/board-view'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { channelBoard } from './workspace/channel-attention.ts'
import { withoutArchiveError } from './workspace/components/ThreadArchive.ts'
import { StopTeam } from './workspace/room-commands.ts'
import { onScreenChannel, roomKey } from './workspace/room-panel.ts'
import type { BoardScope, TeamStop } from './workspace/room-panel.ts'
import { idleStop } from './workspace/run-stop-state.ts'
import { settledTeamStop, staleMemberStops, waitingMember } from './workspace/team-stop.ts'
import { outboxHeld } from './workspace/thread-draft.ts'

type Queries = Pick<Parameters<typeof pickedThread>[0]['queries'], 'workspace'>

export const settledStopsSubscription = ({ stops, rooms }: AppModel, { workspace }: Queries) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const { threads } = workspace.value

  return (
    (staleMemberStops(stops, threads).length > 0 ||
      Record.some(rooms.teamStops, (stop, key) => settledTeamStop(key, stop, threads) !== stop)) &&
    Subscription.make('settled-stops', Stream.make(AppMessage.SettledStops()))
  )
}

type Update = Parameters<typeof pickedThread>[0]

const evolved = ($: Update, { key, room }: BoardScope, change: Partial<TeamStop>) => {
  const held = $.model.rooms.teamStops[key]

  return held?.room === room
    ? $.evolve({
        rooms: (rooms: AppModel['rooms']) => ({
          ...rooms,
          teamStops: { ...rooms.teamStops, [key]: { ...held, sending: false, ...change } },
        }),
      })
    : $.model
}

export const requestedMemberStop = AppDef.update('RequestedMemberStop', ($, { id }) => {
  const { workspace, thread } = $.queries

  if (
    !AsyncResult.isSuccess(workspace) ||
    !AsyncResult.isSuccess(thread) ||
    thread.value.id !== id ||
    $.model.stops[id]?.sending
  ) {
    return $.model
  }

  const member = waitingMember(workspace.value.rooms, thread.value, $.model.archives[id])

  if (!member) {
    return $.model
  }

  const request: StopRequest = { ...member, member: id }

  const failed = (reason: WorkspaceError['reason'] = 'Unavailable') =>
    AppMessage.FailedStop({ id, runId: null, reason })

  return $.evolve({
    drafts: (drafts) => outboxHeld(drafts, id),
    stops: (stops) => ({ ...stops, [id]: { ...idleStop, sending: true } }),
    archives: (archives) => withoutArchiveError(archives, id),
  }).run(
    StopTeam.make(request).pipe(
      Command.match({
        onSuccess: ({ members, complete }) =>
          complete && members.every(({ result }) => result !== 'Unconfirmed')
            ? AppMessage.StoppedRun({ id, runId: null })
            : failed(),
        onFailure: (failure) =>
          failed(failure._tag === 'WorkspaceError' ? failure.reason : undefined),
      }),
    ),
  )
})

export const teamStopUpdates = {
  RequestedTeamStop: AppDef.update('RequestedTeamStop', ($, { key }) => {
    const { workspace } = $.queries
    const target = onScreenChannel($.model)

    if (!target || roomKey(target) !== key || !AsyncResult.isSuccess(workspace)) {
      return $.model
    }

    const room = channelBoard(workspace.value.rooms, target)?.room
    const held = $.model.rooms.teamStops[key]

    if (!room || (held?.room === room && held.sending)) {
      return $.model
    }

    const stop = {
      room,
      sending: true,
      failure: null,
      unconfirmed: [],
      complete: true,
      stopped: 'No' as const,
    }

    return $.evolve({
      rooms: (rooms) => ({ ...rooms, teamStops: { ...rooms.teamStops, [key]: stop } }),
    }).run(
      StopTeam.make({ ...target, room }).pipe(
        Command.match({
          onSuccess: (result) => AppMessage.StoppedTeam({ key, room, result }),
          onFailure: ({ reason }) => AppMessage.FailedTeamStop({ key, room, reason }),
        }),
      ),
    )
  }),
  StoppedTeam: AppDef.update('StoppedTeam', ($, { result, ...scope }) =>
    evolved($, scope, {
      complete: result.complete,
      stopped:
        result.complete && result.members.every(({ result: state }) => state.endsWith('Stopped'))
          ? 'Confirmed'
          : 'No',
      unconfirmed: result.members.flatMap(({ thread, result: state }) =>
        state === 'Unconfirmed' ? [thread] : [],
      ),
    }),
  ),
  FailedTeamStop: AppDef.update('FailedTeamStop', ($, { reason, ...scope }) =>
    evolved($, scope, { failure: reason }),
  ),
  OpenedMemberCommands: AppDef.update('OpenedMemberCommands', ($, { id }) =>
    $.combine(
      ($) => pickedThread($, AppMessage.PickedThread({ id })),
      ($) => $.evolve({ workerPanel: (panel) => ({ ...panel, tray: 'Commands' as const }) }),
    ),
  ),
  RequestedMemberStop: requestedMemberStop,
  SettledStops: AppDef.update('SettledStops', ($) => {
    const { workspace } = $.queries

    if (!AsyncResult.isSuccess(workspace)) {
      return $.model
    }

    const { threads } = workspace.value
    const stale = new Set(staleMemberStops($.model.stops, threads))

    return $.evolve({
      stops: Record.filter((_, id) => !stale.has(id)),
      rooms: (rooms) => ({
        ...rooms,
        teamStops: Record.map(rooms.teamStops, (stop, key) => settledTeamStop(key, stop, threads)),
      }),
    })
  }),
}

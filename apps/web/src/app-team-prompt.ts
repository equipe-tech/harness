import type { ThreadId } from '@harness/contracts/ids'
import type { RoomFailure } from '@harness/contracts/room'
import { Array as Arr } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { FocusMovedRow } from './app-room-loss.ts'
import { visibleWorkspace } from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { withoutArchiveError, withoutNoticed } from './workspace/components/ThreadArchive.ts'
import { ReadTeam, RestoreMembers } from './workspace/room-commands.ts'
import {
  confirmation,
  knownTeam,
  newcomers,
  refreshedEdit,
  teamPrompt,
} from './workspace/team-prompt.ts'
import type { TeamEdit, TeamPrompt } from './workspace/team-prompt.ts'
import { PlaceThreads } from './workspace/thread-placement.ts'
import { isReconnecting } from './workspace/workspace-connection.ts'

type Update = Parameters<typeof visibleWorkspace>[0]

const readTeam = ($: Update, prompt: TeamPrompt) => {
  const sequence = $.model.groupSequence + 1

  return $.evolve({
    groupSequence: sequence,
    groupPending: false,
    groupError: null,
    groupEditor: null,
    lifecycleBatch: null,
    groupMenu: null,
    threadMenu: null,
    threadOptions: false,
    rooms: { ...$.model.rooms, team: { ...prompt, audience: null, sending: false } },
  }).run(
    ReadTeam.make({ target: prompt.target, lost: prompt.lost }).pipe(
      Command.match({
        onSuccess: (read) => AppMessage.ReadTeamPrompt({ sequence, ...read }),
        onFailure: ({ reason }) => AppMessage.FailedTeamPrompt({ sequence, reason }),
      }),
    ),
  )
}

export const startedTeamPrompt = (
  $: Update,
  edit: TeamEdit,
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
) => {
  const prompt = teamPrompt(workspace, edit)

  return prompt && knownTeam(workspace, prompt) ? readTeam($, prompt) : undefined
}

export const requestedRestorePrompt = ($: Update, id: ThreadId, refused: boolean) => {
  const { team } = $.model.rooms
  const workspace = visibleWorkspace($)
  const prompt = workspace && teamPrompt(workspace, { _tag: 'Restore', threads: [id] })

  if (!prompt || !(refused || knownTeam(workspace, prompt))) {
    return undefined
  }

  if (!team) {
    return readTeam($, prompt)
  }

  const { edit, sending, target } = team

  return edit._tag === 'Restore' &&
    !sending &&
    target.group === prompt.target.group &&
    !edit.threads.includes(id)
    ? $.evolve({
        rooms: {
          ...$.model.rooms,
          team: { ...team, edit: { ...edit, threads: Arr.append(edit.threads, id) } },
        },
      })
    : $.model
}

const currentPrompt = ({ rooms, groupSequence }: AppModel, sequence: number) =>
  groupSequence === sequence ? rooms.team : null

const closed = ($: Update, { edit }: TeamPrompt, done: boolean) => {
  const restored = done && edit._tag === 'Restore' ? edit.threads : []

  return $.evolve({
    rooms: { ...$.model.rooms, team: null },
    ...(done && edit._tag !== 'Restore' && { selection: null }),
    archives: (archives) => restored.reduce(withoutArchiveError, archives),
    archiveNotice: (notice) => restored.reduce(withoutNoticed, notice),
  }).run(FocusMovedRow.make({ thread: newcomers(edit)[0] ?? null, fallback: true }))
}

const sendPrompt = (
  { edit, lost }: TeamPrompt,
  confirmsTeam: ReturnType<typeof confirmation>,
  settled: (failure: RoomFailure | null) => typeof AppMessage.Type,
) => {
  const outcome = Command.match({
    onSuccess: () => settled(null),
    onFailure: (failure: RoomFailure) => settled(failure),
  })

  if (edit._tag === 'Restore') {
    return RestoreMembers.make({ threads: edit.threads, confirmsTeam }).pipe(outcome)
  }

  const deletesRooms = lost.flatMap(({ group, room, posts }) =>
    room === null || posts === null ? [] : [{ group, room, sequence: posts }],
  )

  const confirmed = {
    confirmsTeam,
    ...(Arr.isReadonlyArrayNonEmpty(deletesRooms) && { deletesRooms }),
  }

  return edit._tag === 'Group'
    ? ChangeThreadGroup.make({ request: { ...edit.request, ...confirmed } }).pipe(outcome)
    : PlaceThreads.make({ ...edit.request, ...confirmed }).pipe(outcome)
}

const stale = ({ reason }: RoomFailure) => reason === 'Changed' || reason === 'DeletionChanged'

export const teamPromptUpdates = {
  ReadTeamPrompt: AppDef.update('ReadTeamPrompt', ($, { sequence, audience, lost }) => {
    const prompt = currentPrompt($.model, sequence)
    const workspace = visibleWorkspace($)

    return prompt && workspace
      ? $.evolve({
          rooms: {
            ...$.model.rooms,
            team: { ...prompt, edit: refreshedEdit(workspace.threads, prompt), audience, lost },
          },
        })
      : $.model
  }),
  FailedTeamPrompt: AppDef.update('FailedTeamPrompt', ($, { sequence, reason }) => {
    const prompt = currentPrompt($.model, sequence)

    return prompt
      ? $.evolve({ rooms: { ...$.model.rooms, team: { ...prompt, error: reason } } })
      : $.model
  }),
  ConfirmedTeamPrompt: AppDef.update('ConfirmedTeamPrompt', ($, { sequence }) => {
    const prompt = currentPrompt($.model, sequence)

    if (!prompt || prompt.sending || isReconnecting($.queries.workspace)) {
      return $.model
    }

    if (!prompt.audience) {
      return prompt.error === null ? $.model : readTeam($, { ...prompt, error: null })
    }

    return $.evolve({
      rooms: {
        ...$.model.rooms,
        team: { ...prompt, sending: true, error: null, working: [] },
      },
    }).run(
      sendPrompt(prompt, confirmation(prompt.edit, prompt.audience), (failure) =>
        AppMessage.SettledTeamPrompt({ sequence, failure }),
      ),
    )
  }),
  ClosedTeamPrompt: AppDef.update('ClosedTeamPrompt', ($, { sequence }) => {
    const prompt = currentPrompt($.model, sequence)

    return prompt && !prompt.sending ? closed($, prompt, false) : $.model
  }),
  SettledTeamPrompt: AppDef.update('SettledTeamPrompt', ($, { sequence, failure }) => {
    const prompt = currentPrompt($.model, sequence)

    if (!prompt?.sending) {
      return $.model
    }

    if (failure === null) {
      return closed($, prompt, true)
    }

    if (stale(failure)) {
      return readTeam($, { ...prompt, error: 'Changed' })
    }

    return $.evolve({
      rooms: {
        ...$.model.rooms,
        team: {
          ...prompt,
          sending: false,
          error: failure.reason,
          working: failure._tag === 'RoomError' ? (failure.threads ?? []) : [],
        },
      },
    })
  }),
}

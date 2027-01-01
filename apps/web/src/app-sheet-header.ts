import type { View } from 'effect/ui'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { workerActions } from './app-activity.ts'
import type { ParticipantEntry } from './app-participant-view.ts'
import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { originLink, participantOpener } from './workspace/components/ParticipantOpener.ts'
import { roomOpener } from './workspace/components/RoomOpener.ts'
import type { memberRoom } from './workspace/components/RoomOpener.ts'
import { threadOptions } from './workspace/components/ThreadOptions.ts'
import { threadTitleBar } from './workspace/components/ThreadTitleBar.ts'
import { threadUsage } from './workspace/components/ThreadUsage.ts'
import { workersOpener } from './workspace/components/WorkerBadges.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'
import { archiveState } from './workspace/thread-summary.ts'

type TitleBar = Parameters<typeof threadTitleBar<typeof AppMessage.Type>>[1] & {
  readonly room?: ReturnType<typeof memberRoom>
  readonly participants?: ParticipantEntry
}

const headerRoom = (h: H, state: AppModel, { room }: TitleBar) => {
  const shown = onScreenRoom(state)

  if (!room?.on || (shown && roomKey(shown) === room.key)) {
    return undefined
  }

  const { origin } = state.rooms

  return roomOpener(h, {
    ...room,
    open: AppMessage.OpenedRoom({ ...room.target, from: 'Thread' }),
    origin: origin?.from === 'Thread' && origin.key === room.key,
  }).class('room-opener')
}

const optionsControl = (h: H, state: AppModel, { detail: thread, summary }: TitleBar) =>
  thread !== undefined &&
  !thread.starting &&
  thread.coordinator === undefined &&
  threadOptions(h, {
    open: state.threadOptions,
    ...archiveState(thread, state.archives[thread.id], summary),
    changedOpen: (open) => AppMessage.ChangedThreadOptions({ open }),
    archive: AppMessage.RequestedArchive({ id: thread.id }),
    unarchive: AppMessage.RequestedUnarchive({ id: thread.id }),
    remove: AppMessage.RequestedDelete({ id: thread.id }),
  })

const sidebarKeys = 'Meta+B Control+B'

export const sidebarToggle = (h: H, state: AppModel, label: string) =>
  h.button
    .class('toggle-sidebar')
    .attrs({
      type: 'button',
      ...namedHint(label),
      'aria-keyshortcuts': sidebarKeys,
      'aria-controls': 'workspace-sidebar',
      'aria-expanded': `${state.panelOpen}`,
    })
    .on('click', AppMessage.ToggledSidebar())
    .children(icon(h, 'panel'))

export const sidebarToggles = (h: H, state: AppModel) => [
  sidebarToggle(h, state, 'Toggle workspace sidebar'),
  h.button
    .class(`toggle-rail ${buttonClass({ variant: 'ghost', iconOnly: true })}`)
    .attrs({
      type: 'button',
      'aria-label': state.rail.collapsed
        ? 'Expand workspace sidebar'
        : 'Collapse workspace sidebar',
      'aria-keyshortcuts': sidebarKeys,
      'aria-controls': 'workspace-sidebar',
      'aria-expanded': `${!state.rail.collapsed}`,
    })
    .on('click', AppMessage.ToggledRail())
    .children(icon(h, 'panel')),
]

const participantOrigin = (h: H, { participants }: TitleBar) =>
  participants?.origin && originLink(h, participants.origin)

const participantControl = (h: H, { participants }: TitleBar, ready: boolean) =>
  ready && participants && participantOpener(h, participants)

export const sheetHeader = (
  h: H,
  state: AppModel,
  bar: TitleBar,
  workers = false,
  live = false,
  triage?: View.Content<typeof AppMessage.Type>,
) =>
  h.header
    .class('sheet-header')
    .children(
      ...sidebarToggles(h, state),
      ...threadTitleBar(h, bar),
      participantOrigin(h, bar),
      triage,
      bar.detail && threadUsage(h, bar.detail),
      live && optionsControl(h, state, bar),
      participantControl(h, bar, workers),
      headerRoom(h, state, bar),
      workers &&
        !bar.detail?.starting &&
        !state.workerPanel.open &&
        workersOpener(h, workerActions),
    )

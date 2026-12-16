import { Stream } from 'effect'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { pickedSettingsArea } from './app-settings.ts'
import { AppMessage } from './app-state.ts'
import {
  pendingAfter,
  staleUpdateToasts,
  toastAction,
  updateNotices,
} from './desktop-update-status.ts'
import {
  AnnounceDesktopUpdate,
  CheckDesktopUpdate,
  desktopUpdateBridge,
  desktopUpdateArrivals,
  InstallDesktopUpdate,
} from './desktop-updates.ts'
import type { DesktopUpdate } from './desktop-updates.ts'

export const desktopUpdateSubscription = () => {
  const bridge = desktopUpdateBridge()

  return (
    bridge !== undefined &&
    Subscription.make(
      'desktop-updates',
      Stream.map(desktopUpdateArrivals(bridge), AppMessage.ReceivedDesktopUpdate),
    )
  )
}

const received = AppDef.update('ReceivedDesktopUpdate', ($, { state, initial }) => {
  const previous = $.model.desktopUpdate

  if (initial && previous !== null) {
    return $.model
  }

  const { notices, announced } = updateNotices(state, previous?.announced ?? [])
  const shown = $.model.preferences.inAppNotifications ? notices : []

  return $.evolve({
    desktopUpdate: { state, pending: pendingAfter(previous?.pending ?? null, state), announced },
  }).run(
    ...staleUpdateToasts(previous?.state ?? null, state).map((key) =>
      Command.interrupt(AnnounceDesktopUpdate, { key }),
    ),
    ...shown.map((notice) => AnnounceDesktopUpdate.make(notice)),
  )
})

const canCheck = ({ state, pending }: DesktopUpdate) =>
  pending === null && state.status !== 'Checking' && state.status !== 'Downloading'

const canInstall = ({ state, pending }: DesktopUpdate, version: string) =>
  pending === null && state.status === 'Ready' && state.version === version

const pending = (update: DesktopUpdate, kind: 'Check' | 'Install') => ({
  desktopUpdate: { ...update, pending: kind },
})

const requested = AppDef.update('RequestedDesktopUpdate', ($, { action }) => {
  const update = $.model.desktopUpdate

  if (action._tag === 'Open') {
    return $.evolve(pickedSettingsArea($.model, 'Updates'))
  }

  if (update === null) {
    return $.model
  }

  if (action._tag === 'Check') {
    return canCheck(update)
      ? $.evolve(pending(update, 'Check')).run(
          CheckDesktopUpdate.make().pipe(
            Command.map((accepted) => AppMessage.SettledUpdateCheck({ accepted })),
          ),
        )
      : $.model
  }

  const { version } = action

  return canInstall(update, version)
    ? $.evolve(pending(update, 'Install')).run(
        InstallDesktopUpdate.make({ version }).pipe(
          Command.map((result) => AppMessage.SettledUpdateInstall({ version, result })),
        ),
      )
    : $.model
})

const settledCheck = AppDef.update('SettledUpdateCheck', ($, { accepted }) => {
  const update = $.model.desktopUpdate

  if (update?.pending !== 'Check' || (accepted && update.state.status === 'Checking')) {
    return $.model
  }

  return $.evolve({ desktopUpdate: { ...update, pending: null } })
})

const settledInstall = AppDef.update('SettledUpdateInstall', ($, { version, result }) => {
  const update = $.model.desktopUpdate

  if (
    update?.pending !== 'Install' ||
    update.state.version !== version ||
    result === 'Installing'
  ) {
    return $.model
  }

  return $.evolve({ desktopUpdate: { ...update, pending: null } })
})

export const openedUpdateToast = AppDef.update('OpenedAlert', ($, { key }) =>
  $.combine(
    ($) => $.run(Command.interrupt(AnnounceDesktopUpdate, { key })),
    ($) =>
      requested(
        $,
        AppMessage.RequestedDesktopUpdate({ action: toastAction(key, $.model.desktopUpdate) }),
      ),
  ),
)

export const dismissedUpdateToast = AppDef.update('DismissedAlert', ($, { key }) =>
  $.run(Command.interrupt(AnnounceDesktopUpdate, { key })),
)

export const desktopUpdateUpdates = {
  ReceivedDesktopUpdate: received,
  RequestedDesktopUpdate: requested,
  SettledUpdateCheck: settledCheck,
  SettledUpdateInstall: settledInstall,
}

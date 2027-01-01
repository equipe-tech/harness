import type { ThreadId } from '@harness/contracts/ids'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { strayDockThread } from './app-participant-watch.ts'
import { selectedId } from './app-queries.ts'
import { focusThreadInput } from './app-side-chats.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { restoredPanel } from './app-thread-navigation.ts'
import { ParticipantOpener } from './workspace/components/ParticipantOpener.ts'
import { RoomOpener } from './workspace/components/RoomOpener.ts'
import { PanelOpener } from './workspace/components/WorkerBadges.ts'
import { savedPanelWidth, savedRail } from './workspace/shell-layout.ts'
import {
  cancelledRailResize,
  movedRailResize,
  nudgedRail,
  startedRailResize,
  toggledRail,
} from './workspace/sidebar-rail.ts'
import { ownsDrag } from './workspace/width-drag.ts'
import {
  cancelledResize,
  dismissedPanel,
  focusedSideChat,
  leftRoom,
  movedResize,
  shownParticipants,
  shownRoom,
  nudgedWidth,
  startedResize,
} from './workspace/worker-panel.ts'

const releasedPointer = AppDef.update('ReleasedPointer', ($, { pointer }) => {
  const { rail, workerPanel } = $.model
  const railEnds = ownsDrag(rail.resize, pointer)
  const panelEnds = ownsDrag(workerPanel.resize, pointer)

  if (!railEnds && !panelEnds) {
    return $.model
  }

  const nextRail = railEnds ? { ...rail, resize: null } : rail
  const nextPanel = panelEnds ? { ...workerPanel, resize: null } : workerPanel

  return $.evolve({ rail: nextRail, workerPanel: nextPanel }).run(
    ...(railEnds ? [savedRail(nextRail)] : []),
    ...(panelEnds ? [savedPanelWidth(nextPanel)] : []),
  )
})

const toggledPanelSize = AppDef.update('ToggledWorkerPanelSize', ($) => {
  const panel = $.model.workerPanel
  const next = { ...panel, resize: null, maximized: !panel.maximized }

  return panel.resize === null
    ? $.evolve({ workerPanel: next })
    : $.evolve({ workerPanel: next }).run(savedPanelWidth(next))
})

export const hiddenSidebar = (model: AppModel) =>
  model.overlaidSidebar ? !model.panelOpen : model.rail.collapsed

const focusRoomOpener = ($: Parameters<typeof toggledPanelSize>[0]) => {
  const { model, queries, props } = $
  const id = selectedId(queries.workspace, model, props.selected)

  if (id && model.rooms.origin?.from === 'Group' && hiddenSidebar(model)) {
    return focusThreadInput($, id)
  }

  return HtmlCommand.focus(RoomOpener, ({ found }) =>
    !found && id ? AppMessage.MissedRoomOpener({ id }) : Component.noop,
  )
}

const focusParticipantOpener = ({ model, queries, props }: AppUpdate) => {
  const id = selectedId(queries.workspace, model, props.selected)

  return HtmlCommand.focus(ParticipantOpener, ({ found }) =>
    !found && id ? AppMessage.MissedParticipantOpener({ id }) : Component.noop,
  )
}

const closedWorkerPanel = AppDef.update('ClosedWorkerPanel', ($) => {
  const panel = $.model.workerPanel
  const next = dismissedPanel(leftRoom(panel))
  const room = shownRoom(panel)

  const closed = $.evolve({
    workerPanel: next,
    rooms: (rooms) => ({ ...rooms, menu: null, turningOff: null }),
    pullRequests: (pullRequests) => ({ ...pullRequests, menu: null }),
  })

  return closed.run(
    ...(panel.resize === null ? [] : [savedPanelWidth(next)]),
    ...(room ? [focusRoomOpener($)] : []),
    ...(shownParticipants(panel) ? [focusParticipantOpener($)] : []),
    ...(focusedSideChat(panel) === null
      ? []
      : [HtmlCommand.focus(PanelOpener, () => Component.noop)]),
  )
})

const missedOpener = ($: AppUpdate, { id }: { readonly id: ThreadId }) =>
  selectedId($.queries.workspace, $.model, $.props.selected) === id
    ? $.run(focusThreadInput($, id))
    : $.model

export const shellLayoutUpdates = {
  ToggledWorkerPanelSize: toggledPanelSize,
  ClosedWorkerPanel: closedWorkerPanel,
  MissedRoomOpener: AppDef.update('MissedRoomOpener', missedOpener),
  MissedParticipantOpener: AppDef.update('MissedParticipantOpener', missedOpener),
  LeftParticipantDock: AppDef.update('LeftParticipantDock', ($, { id }) =>
    strayDockThread($) === id ? $.evolve({ workerPanel: restoredPanel($, id) }) : $.model,
  ),
  StartedPanelResize: AppDef.update('StartedPanelResize', ($, { x, pointer }) =>
    $.evolve({ workerPanel: (panel) => startedResize(panel, x, pointer) }),
  ),
  MovedPanelResize: AppDef.update('MovedPanelResize', ($, { x, pointer }) =>
    $.evolve({ workerPanel: (panel) => movedResize(panel, x, pointer) }),
  ),
  CancelledPanelResize: AppDef.update('CancelledPanelResize', ($) =>
    $.evolve({ workerPanel: cancelledResize }),
  ),
  NudgedPanelWidth: AppDef.update('NudgedPanelWidth', ($, { steps }) => {
    const next = nudgedWidth($.model.workerPanel, steps)

    return $.evolve({ workerPanel: next }).run(savedPanelWidth(next))
  }),
  ToggledRail: AppDef.update('ToggledRail', ($) => {
    const next = toggledRail($.model.rail)

    return $.evolve({ rail: next }).run(savedRail(next))
  }),
  StartedRailResize: AppDef.update('StartedRailResize', ($, { x, pointer }) =>
    $.evolve({ rail: (rail) => startedRailResize(rail, x, pointer) }),
  ),
  MovedRailResize: AppDef.update('MovedRailResize', ($, { x, pointer }) =>
    $.evolve({ rail: (rail) => movedRailResize(rail, x, pointer) }),
  ),
  CancelledRailResize: AppDef.update('CancelledRailResize', ($) =>
    $.evolve({ rail: cancelledRailResize }),
  ),
  NudgedRailWidth: AppDef.update('NudgedRailWidth', ($, { steps }) => {
    const next = nudgedRail($.model.rail, steps)

    return $.evolve({ rail: next }).run(savedRail(next))
  }),
  ReleasedPointer: releasedPointer,
  CancelledPointer: AppDef.update('CancelledPointer', ($, { pointer }) =>
    $.evolve({
      rail: (rail) => (ownsDrag(rail.resize, pointer) ? cancelledRailResize(rail) : rail),
      workerPanel: (panel) => (ownsDrag(panel.resize, pointer) ? cancelledResize(panel) : panel),
    }),
  ),
}

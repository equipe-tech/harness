import { AppDef } from './app-definition.ts'
import type { AppModel } from './app-state.ts'
import { shellLayoutSaves } from './workspace/shell-layout.ts'
import {
  cancelledRailResize,
  endedRailResize,
  movedRailResize,
  nudgedRail,
  startedRailResize,
  toggledRail,
} from './workspace/sidebar-rail.ts'
import { ownsDrag } from './workspace/width-drag.ts'
import {
  cancelledResize,
  endedResize,
  movedResize,
  nudgedWidth,
  startedResize,
} from './workspace/worker-panel.ts'

type Shell = Pick<AppModel, 'rail' | 'workerPanel'>

const changedShell = (model: AppModel, change: Partial<Shell>) => {
  const next = { rail: model.rail, workerPanel: model.workerPanel, ...change }

  return { next, saves: shellLayoutSaves(model, next) }
}

const toggledRailLayout = AppDef.update('ToggledRail', ($) => {
  const { next, saves } = changedShell($.model, { rail: toggledRail($.model.rail) })

  return $.evolve(next).run(...saves)
})

const cancelledRailLayout = AppDef.update('CancelledRailResize', ($) => {
  const { next, saves } = changedShell($.model, { rail: cancelledRailResize($.model.rail) })

  return $.evolve(next).run(...saves)
})

const nudgedRailLayout = AppDef.update('NudgedRailWidth', ($, { steps }) => {
  const { next, saves } = changedShell($.model, { rail: nudgedRail($.model.rail, steps) })

  return $.evolve(next).run(...saves)
})

const cancelledPanelLayout = AppDef.update('CancelledPanelResize', ($) => {
  const { next, saves } = changedShell($.model, {
    workerPanel: cancelledResize($.model.workerPanel),
  })

  return $.evolve(next).run(...saves)
})

const nudgedPanelLayout = AppDef.update('NudgedPanelWidth', ($, { steps }) => {
  const { next, saves } = changedShell($.model, {
    workerPanel: nudgedWidth($.model.workerPanel, steps),
  })

  return $.evolve(next).run(...saves)
})

const releasedPointer = AppDef.update('ReleasedPointer', ($, { pointer }) => {
  const { rail, workerPanel } = $.model

  const { next, saves } = changedShell($.model, {
    rail: ownsDrag(rail.resize, pointer) ? endedRailResize(rail) : rail,
    workerPanel: ownsDrag(workerPanel.resize, pointer) ? endedResize(workerPanel) : workerPanel,
  })

  return $.evolve(next).run(...saves)
})

const cancelledPointer = AppDef.update('CancelledPointer', ($, { pointer }) => {
  const { rail, workerPanel } = $.model

  const { next, saves } = changedShell($.model, {
    rail: ownsDrag(rail.resize, pointer) ? cancelledRailResize(rail) : rail,
    workerPanel: ownsDrag(workerPanel.resize, pointer) ? cancelledResize(workerPanel) : workerPanel,
  })

  return $.evolve(next).run(...saves)
})

export const shellLayoutUpdates = {
  StartedPanelResize: AppDef.update('StartedPanelResize', ($, { x, pointer }) =>
    $.evolve({ workerPanel: (panel) => startedResize(panel, x, pointer) }),
  ),
  MovedPanelResize: AppDef.update('MovedPanelResize', ($, { x, pointer }) =>
    $.evolve({ workerPanel: (panel) => movedResize(panel, x, pointer) }),
  ),
  CancelledPanelResize: cancelledPanelLayout,
  NudgedPanelWidth: nudgedPanelLayout,
  ToggledRail: toggledRailLayout,
  StartedRailResize: AppDef.update('StartedRailResize', ($, { x, pointer }) =>
    $.evolve({ rail: (rail) => startedRailResize(rail, x, pointer) }),
  ),
  MovedRailResize: AppDef.update('MovedRailResize', ($, { x, pointer }) =>
    $.evolve({ rail: (rail) => movedRailResize(rail, x, pointer) }),
  ),
  CancelledRailResize: cancelledRailLayout,
  NudgedRailWidth: nudgedRailLayout,
  ReleasedPointer: releasedPointer,
  CancelledPointer: cancelledPointer,
}

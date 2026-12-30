import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { WorkspaceResult } from '../app-sheet.ts'
import type { AppModel } from '../app-state.ts'
import { clampWidth, ownsDrag, WidthDrag } from './width-drag.ts'

export const railLimits = { min: 200, max: 360, step: 16 }

export const overlaidSidebarQuery = '(max-width: 760px)'

export const showsSidebarOverlay = (shell: {
  readonly panelOpen: boolean
  readonly overlaidSidebar: boolean
}) => shell.panelOpen && shell.overlaidSidebar

export const showsWorkspaceSidebar = (
  { settings, overlaidSidebar, panelOpen, usageDialogOpen, rail }: AppModel,
  workspace: WorkspaceResult,
) =>
  settings === null &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.preview &&
  (overlaidSidebar ? panelOpen || usageDialogOpen : !rail.collapsed)

const collapseDistance = 72

export const SidebarRail = Schema.Struct({
  width: Schema.Number,
  collapsed: Schema.Boolean,
  animated: Schema.Boolean,
  resize: Schema.NullOr(Schema.Struct({ ...WidthDrag.fields, collapsed: Schema.Boolean })),
})

export type SidebarRail = typeof SidebarRail.Type

export const openRail: SidebarRail = {
  width: 264,
  collapsed: false,
  animated: false,
  resize: null,
}

export const toggledRail = (rail: SidebarRail): SidebarRail => ({
  ...rail,
  collapsed: !rail.collapsed,
  animated: true,
  resize: null,
})

export const shownRail = (rail: SidebarRail): SidebarRail =>
  rail.collapsed ? { ...rail, collapsed: false, animated: true, resize: null } : rail

export const startedRailResize = (rail: SidebarRail, x: number, pointer: number): SidebarRail => ({
  ...rail,
  animated: false,
  resize: { x, width: rail.width, pointer, collapsed: rail.collapsed },
})

export const movedRailResize = (rail: SidebarRail, x: number, pointer: number): SidebarRail => {
  if (rail.resize === null || !ownsDrag(rail.resize, pointer)) {
    return rail
  }

  const { resize } = rail
  const width = (resize.collapsed ? 0 : resize.width) + x - resize.x

  const collapsed = width < railLimits.min - collapseDistance
  const animated = rail.animated || collapsed !== rail.collapsed

  return collapsed
    ? { ...rail, collapsed, animated, width: resize.width }
    : { ...rail, collapsed, animated, width: clampWidth(railLimits, width) }
}

export const cancelledRailResize = (rail: SidebarRail): SidebarRail =>
  rail.resize === null
    ? rail
    : { ...rail, width: rail.resize.width, collapsed: rail.resize.collapsed, resize: null }

export const nudgedRail = (rail: SidebarRail, steps: number): SidebarRail => ({
  ...rail,
  collapsed: false,
  animated: false,
  width: clampWidth(railLimits, rail.width + steps * railLimits.step),
})

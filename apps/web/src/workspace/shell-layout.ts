import { Effect, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { withStorageLock } from '../settings/storage-lock.ts'
import { openRail, railLimits } from './sidebar-rail.ts'
import type { SidebarRail } from './sidebar-rail.ts'
import { SidebarShelf } from './sidebar-views.ts'
import { clampWidth } from './width-drag.ts'
import { closedWorkerPanel, panelWidthLimits } from './worker-panel.ts'
import type { WorkerPanel } from './worker-panel.ts'

export const ShellLayout = Schema.Struct({
  sidebarWidth: Schema.Finite,
  sidebarCollapsed: Schema.Boolean,
  panelWidth: Schema.Finite,
  splitDiff: Schema.optionalKey(Schema.Boolean),
  foldedGroups: Schema.optionalKey(Schema.Array(Schema.String)),
  openShelves: Schema.optionalKey(Schema.Array(SidebarShelf)),
})

type ShellLayout = typeof ShellLayout.Type

type Shell = {
  readonly rail: SidebarRail
  readonly workerPanel: WorkerPanel
  readonly collapsed: ReadonlyArray<string>
  readonly openShelves: ReadonlyArray<SidebarShelf>
}

const shellLayoutKey = 'harness/shell-layout'

const defaultLayout: ShellLayout = {
  sidebarWidth: openRail.width,
  sidebarCollapsed: openRail.collapsed,
  panelWidth: closedWorkerPanel.width,
}

const layoutStore = Effect.map(KeyValueStore.KeyValueStore, (store) =>
  KeyValueStore.toSchemaStore(store, ShellLayout),
)

export const loadShellLayout = layoutStore.pipe(
  Effect.flatMap((store) => store.get(shellLayoutKey)),
  Effect.map(Option.getOrNull),
  Effect.orElseSucceed(() => null),
)

export const restoredShell = (layout: ShellLayout | null): Shell => {
  const {
    sidebarWidth,
    sidebarCollapsed,
    panelWidth,
    splitDiff,
    foldedGroups = [],
    openShelves = [],
  } = layout ?? defaultLayout

  return {
    rail: { ...openRail, width: clampWidth(railLimits, sidebarWidth), collapsed: sidebarCollapsed },
    workerPanel: {
      ...closedWorkerPanel,
      width: clampWidth(panelWidthLimits, panelWidth),
      splitDiff: splitDiff ?? closedWorkerPanel.splitDiff,
    },
    collapsed: foldedGroups,
    openShelves,
  }
}

export class SaveShellLayout extends Command.Service<SaveShellLayout>()(
  'workspace/SaveShellLayout',
  { args: Struct.map(ShellLayout.fields, Schema.optionalKey), mode: 'queue' },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      layoutStore,
      (layouts) => (change) =>
        layouts.get(shellLayoutKey).pipe(
          Effect.map(Option.getOrElse(() => defaultLayout)),
          Effect.orElseSucceed(() => defaultLayout),
          Effect.flatMap((saved) => layouts.set(shellLayoutKey, { ...saved, ...change })),
          Effect.mapError(() => 'Unsaved' as const),
          withStorageLock(shellLayoutKey),
          Effect.ignore({ log: 'Warn', message: 'Could not save the shell layout' }),
        ),
    ),
  )
}

export const savedRail = ({ width, collapsed }: SidebarRail) =>
  SaveShellLayout.make({ sidebarWidth: width, sidebarCollapsed: collapsed }).pipe(Command.asNoop)

export const savedPanelWidth = ({ width }: WorkerPanel) =>
  SaveShellLayout.make({ panelWidth: width }).pipe(Command.asNoop)

export const savedDiffLayout = (splitDiff: boolean) =>
  SaveShellLayout.make({ splitDiff }).pipe(Command.asNoop)

export const savedFoldedGroups = (foldedGroups: ReadonlyArray<string>) =>
  SaveShellLayout.make({ foldedGroups }).pipe(Command.asNoop)

export const savedOpenShelves = (openShelves: ReadonlyArray<SidebarShelf>) =>
  SaveShellLayout.make({ openShelves }).pipe(Command.asNoop)

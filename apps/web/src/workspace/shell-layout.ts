import { Effect, Option, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { openRail, railLimits } from './sidebar-rail.ts'
import type { SidebarRail } from './sidebar-rail.ts'
import { clampWidth } from './width-drag.ts'
import { closedWorkerPanel, panelWidthLimits } from './worker-panel.ts'
import type { WorkerPanel } from './worker-panel.ts'

export const ShellLayout = Schema.Struct({
  sidebarWidth: Schema.Finite,
  sidebarCollapsed: Schema.Boolean,
  panelWidth: Schema.Finite,
})

type ShellLayout = typeof ShellLayout.Type

type Shell = { readonly rail: SidebarRail; readonly workerPanel: WorkerPanel }

const shellLayoutKey = 'harness/shell-layout'

export const loadShellLayout = Effect.map(KeyValueStore.KeyValueStore, (store) =>
  KeyValueStore.toSchemaStore(store, ShellLayout),
).pipe(
  Effect.flatMap((store) => store.get(shellLayoutKey)),
  Effect.map(Option.getOrNull),
  Effect.orElseSucceed(() => null),
)

export const restoredShell = (layout: ShellLayout | null): Shell =>
  layout === null
    ? { rail: openRail, workerPanel: closedWorkerPanel }
    : {
        rail: {
          ...openRail,
          width: clampWidth(railLimits, layout.sidebarWidth),
          collapsed: layout.sidebarCollapsed,
        },
        workerPanel: {
          ...closedWorkerPanel,
          width: clampWidth(panelWidthLimits, layout.panelWidth),
        },
      }

const shellLayout = ({ rail, workerPanel }: Shell): ShellLayout => ({
  sidebarWidth: rail.width,
  sidebarCollapsed: rail.collapsed,
  panelWidth: workerPanel.width,
})

const resizing = ({ rail, workerPanel }: Shell) =>
  rail.resize !== null || workerPanel.resize !== null

const sameLayout = (before: ShellLayout, after: ShellLayout) =>
  before.sidebarWidth === after.sidebarWidth &&
  before.sidebarCollapsed === after.sidebarCollapsed &&
  before.panelWidth === after.panelWidth

export class SaveShellLayout extends Command.Service<SaveShellLayout>()(
  'workspace/SaveShellLayout',
  { args: ShellLayout.fields, mode: 'switch' },
) {
  static readonly layer = this.toLayer(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const layouts = KeyValueStore.toSchemaStore(store, ShellLayout)

      return (layout) =>
        layouts
          .set(shellLayoutKey, layout)
          .pipe(Effect.ignore({ log: 'Warn', message: 'Could not save the shell layout' }))
    }),
  )
}

export const shellLayoutSaves = (before: Shell, after: Shell) =>
  resizing(after) || (!resizing(before) && sameLayout(shellLayout(before), shellLayout(after)))
    ? []
    : [SaveShellLayout.make(shellLayout(after)).pipe(Command.asNoop)]

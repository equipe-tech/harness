import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Story } from 'effect/ui/testing'

import { AppMessage } from '../app-state.ts'
import { AppNoDeps } from '../App.ts'
import { loadShellLayout, restoredShell, SaveShellLayout, ShellLayout } from './shell-layout.ts'
import { openRail } from './sidebar-rail.ts'
import { closedWorkerPanel } from './worker-panel.ts'

const saves = (story: {
  readonly pending: ReadonlyArray<{
    readonly command: { readonly name: string; readonly args: unknown }
  }>
}) =>
  story.pending
    .filter(({ command }) => command.name === SaveShellLayout.key)
    .map(({ command }) => command.args)

const decodeSave = Schema.decodeUnknownSync(
  Schema.Struct(Struct.map(ShellLayout.fields, Schema.optionalKey)),
)

const memoryStore = SaveShellLayout.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))

const story = () =>
  Story.start(AppNoDeps, { selected: ThreadId.make('coordinator') }).keepPending('workspace')

test('stores only the resizer whose own pointer releases, even while another drag continues', async () => {
  const dragging = story()
    .send(AppMessage.StartedRailResize({ x: 264, pointer: 1 }))
    .send(AppMessage.StartedPanelResize({ x: 1000, pointer: 2 }))
    .send(AppMessage.MovedRailResize({ x: 320, pointer: 1 }))
    .send(AppMessage.MovedPanelResize({ x: 900, pointer: 2 }))
    .send(AppMessage.ReleasedPointer({ pointer: 3 }))

  const foreign = saves(dragging)
  const released = saves(dragging.send(AppMessage.ReleasedPointer({ pointer: 1 })))

  const stored = await Effect.gen(function* () {
    for (const args of [...foreign, ...released]) {
      yield* SaveShellLayout.make(decodeSave(args)).effect
    }

    return yield* loadShellLayout
  }).pipe(Effect.provide(memoryStore), Effect.runPromise)

  expect([foreign.length, stored]).toEqual([
    0,
    { sidebarWidth: 320, sidebarCollapsed: false, panelWidth: 420 },
  ])
})

test('saves the dragged panel width when maximizing ends the drag', () => {
  const maximized = story()
    .send(AppMessage.StartedPanelResize({ x: 1000, pointer: 1 }))
    .send(AppMessage.MovedPanelResize({ x: 900, pointer: 1 }))
    .send(AppMessage.ToggledWorkerPanelSize())

  expect(saves(maximized)).toEqual([{ panelWidth: 520 }])
})

test('does not save a sidebar revealed by Settings with a later panel width change', () => {
  const changed = story()
    .send(AppMessage.ToggledRail())
    .send(AppMessage.OpenedSettings())
    .send(AppMessage.NudgedPanelWidth({ steps: 1 }))

  expect(saves(changed)).toEqual([
    { sidebarWidth: 264, sidebarCollapsed: true },
    { panelWidth: 436 },
  ])
})

test('reopens the sidebar with the same folded groups and open shelves', async () => {
  const toggled = story()
    .send(AppMessage.ToggledProject({ project: '/work/alpha' }))
    .send(AppMessage.ToggledProject({ project: '["/work/beta","release"]' }))
    .send(AppMessage.ToggledProject({ project: '/work/alpha' }))
    .send(AppMessage.ToggledShelf({ shelf: 'Completed' }))

  const initialLayout = await Effect.gen(function* () {
    for (const args of saves(toggled)) {
      yield* SaveShellLayout.make(decodeSave(args)).effect
    }

    return yield* loadShellLayout
  }).pipe(Effect.provide(memoryStore), Effect.runPromise)

  const { model } = Story.start(AppNoDeps, { selected: null, initialLayout }).keepPending(
    'workspace',
  )

  expect([model.collapsed, model.openShelves]).toEqual([
    ['["/work/beta","release"]'],
    ['Completed'],
  ])
})

test('merges edits from different tabs into the saved layout and clamps it on restore', async () => {
  const restored = await Effect.gen(function* () {
    yield* SaveShellLayout.make({ sidebarWidth: 900, sidebarCollapsed: true }).effect

    yield* SaveShellLayout.make({ splitDiff: false }).effect

    yield* SaveShellLayout.make({ panelWidth: 10 }).effect

    return restoredShell(yield* loadShellLayout)
  }).pipe(Effect.provide(memoryStore), Effect.runPromise)

  expect(restored).toEqual({
    rail: { ...openRail, width: 360, collapsed: true },
    workerPanel: { ...closedWorkerPanel, width: 320, splitDiff: false },
    collapsed: [],
    openShelves: [],
  })
})

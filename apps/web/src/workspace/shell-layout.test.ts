import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import {
  loadShellLayout,
  restoredShell,
  SaveShellLayout,
  shellLayoutSaves,
} from './shell-layout.ts'
import { endedRailResize, movedRailResize, openRail, startedRailResize } from './sidebar-rail.ts'
import { closedWorkerPanel, nudgedWidth } from './worker-panel.ts'

const shell = { rail: openRail, workerPanel: closedWorkerPanel }

test('saves the sidebar width when the drag ends and restores it after a reload', async () => {
  const dragging = { ...shell, rail: startedRailResize(openRail, 264, 1) }
  const moved = { ...dragging, rail: movedRailResize(dragging.rail, 320, 1) }
  const released = { ...moved, rail: endedRailResize(moved.rail) }
  const nudged = { ...released, workerPanel: nudgedWidth(released.workerPanel, 2) }

  const restored = await Effect.gen(function* () {
    const saves = [
      ...shellLayoutSaves(shell, dragging),
      ...shellLayoutSaves(dragging, moved),
      ...shellLayoutSaves(moved, released),
      ...shellLayoutSaves(released, nudged),
      ...shellLayoutSaves(nudged, nudged),
    ]

    for (const save of saves) {
      yield* save.effect
    }

    return { saves: saves.length, shell: restoredShell(yield* loadShellLayout) }
  }).pipe(
    Effect.provide(SaveShellLayout.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(restored).toEqual({
    saves: 2,
    shell: { rail: { ...openRail, width: 320 }, workerPanel: { ...closedWorkerPanel, width: 452 } },
  })
})

test('restores a collapsed sidebar and clamps widths outside the limits', () => {
  expect(restoredShell({ sidebarWidth: 900, sidebarCollapsed: true, panelWidth: 10 })).toEqual({
    rail: { ...openRail, width: 360, collapsed: true },
    workerPanel: { ...closedWorkerPanel, width: 320 },
  })
})

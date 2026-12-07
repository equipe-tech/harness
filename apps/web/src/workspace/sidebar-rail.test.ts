import { expect, test } from 'bun:test'

import {
  cancelledRailResize,
  movedRailResize,
  openRail,
  startedRailResize,
} from './sidebar-rail.ts'

test('collapses a sidebar dragged far past its minimum and reopens it when dragged back', () => {
  const dragging = startedRailResize(openRail, 300, 1)

  const at = (x: number) => {
    const { width, collapsed } = movedRailResize(dragging, x, 1)

    return { width, collapsed }
  }

  expect([at(400), at(220), at(150), at(260)]).toEqual([
    { width: 360, collapsed: false },
    { width: 200, collapsed: false },
    { width: 264, collapsed: true },
    { width: 224, collapsed: false },
  ])
})

test('opens a collapsed sidebar once the drag passes the collapse distance', () => {
  const collapsed = { ...openRail, collapsed: true }
  const dragging = startedRailResize(collapsed, 0, 1)

  expect([movedRailResize(dragging, 100, 1).collapsed, movedRailResize(dragging, 140, 1)]).toEqual([
    true,
    { ...dragging, collapsed: false, animated: true, width: 200 },
  ])
})

test('animates a drag only once it collapses or reopens the sidebar', () => {
  const dragging = startedRailResize(openRail, 300, 1)

  expect([
    movedRailResize(dragging, 220, 1).animated,
    movedRailResize(dragging, 150, 1).animated,
  ]).toEqual([false, true])
})

test('restores the width and the collapse when a drag is cancelled', () => {
  const dragged = movedRailResize(startedRailResize(openRail, 300, 1), 100, 1)

  expect(cancelledRailResize(dragged)).toEqual({ ...openRail, animated: true })
})

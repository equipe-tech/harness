import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { windowPlacement } from './window-state.ts'

type Bounds = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

type Placed = Omit<Bounds, 'x' | 'y'> & Partial<Pick<Bounds, 'x' | 'y'>>

const primary = { x: 0, y: 0, width: 1440, height: 900 }

const placed = (saved: string, workAreas = [primary]): Placed => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-window-state-'))

  try {
    writeFileSync(join(directory, 'window-state.json'), saved)

    return windowPlacement(directory, workAreas).bounds
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const state = (bounds: Bounds) => JSON.stringify({ bounds, maximized: true, fullScreen: false })

test('reopens the window where it was while that display remains', () => {
  expect(placed(state({ x: 100, y: 50, width: 1000, height: 700 }))).toEqual({
    x: 100,
    y: 50,
    width: 1000,
    height: 700,
  })
})

test('falls back to the default size when the saved display is gone or the file is invalid', () => {
  const external = state({ x: 2000, y: 100, width: 1000, height: 700 })

  expect([
    placed(external),
    placed('{'),
    placed(state({ x: 0, y: 0, width: 0, height: 10 })),
  ]).toEqual([
    { width: 1280, height: 840 },
    { width: 1280, height: 840 },
    { width: 1280, height: 840 },
  ])
})

test('shrinks a window larger than the display that holds its title bar', () => {
  expect(placed(state({ x: 0, y: 0, width: 2560, height: 1400 }))).toEqual({
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
  })
})

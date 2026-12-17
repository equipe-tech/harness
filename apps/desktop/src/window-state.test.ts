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

const primary = { x: 0, y: 0, width: 1440, height: 900 }

const withProfile = <A>(inProfile: (directory: string) => A) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-window-state-'))

  try {
    return inProfile(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const placed = (
  saved: string,
  workAreas: ReadonlyArray<Bounds> = [primary],
): Partial<Bounds> & Pick<Bounds, 'width' | 'height'> =>
  withProfile((directory) => {
    writeFileSync(join(directory, 'window-state.json'), saved)

    return windowPlacement(directory, workAreas).bounds
  })

const state = (bounds: Bounds) => JSON.stringify({ bounds, maximized: true, fullScreen: false })

const defaults = { width: 1280, height: 840 }

test('reopens the window where it was while that display remains', () => {
  expect(placed(state({ x: 100, y: 50, width: 1000, height: 700 }))).toEqual({
    x: 100,
    y: 50,
    width: 1000,
    height: 700,
  })
})

test('falls back to the default size when the saved display is gone or the file is invalid', () => {
  expect([
    placed(state({ x: 2000, y: 100, width: 1000, height: 700 })),
    placed('{'),
    placed(state({ x: 0, y: 0, width: 0, height: 10 })),
  ]).toEqual([defaults, defaults, defaults])
})

test('moves a shrunk window back onto the narrower display that held its title bar', () => {
  const left = { x: -1280, y: 0, width: 1280, height: 800 }

  expect([
    placed(state({ x: 0, y: 0, width: 2560, height: 1400 })),
    placed(state({ x: -2700, y: 0, width: 1600, height: 700 }), [left, primary]),
  ]).toEqual([
    { x: 0, y: 0, width: 1440, height: 900 },
    { x: -1280, y: 0, width: 1280, height: 700 },
  ])
})

test('a closed full-screen window reopens in full screen at its normal bounds', () => {
  const normal = { x: 40, y: 30, width: 1100, height: 760 }
  const calls: Array<string> = []

  const reopened = withProfile((directory) => {
    windowPlacement(directory, [primary]).capture({
      isVisible: () => true,
      isMinimized: () => false,
      getNormalBounds: () => normal,
      isMaximized: () => false,
      isFullScreen: () => true,
    })

    const placement = windowPlacement(directory, [primary])

    placement.show({
      maximize: () => calls.push('maximize'),
      show: () => calls.push('show'),
      setFullScreen: (flag) => calls.push(`fullScreen ${flag}`),
    })

    return placement.bounds
  })

  expect([reopened, calls]).toEqual([normal, ['show', 'fullScreen true']])
})

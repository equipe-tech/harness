import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect, Option, Schema } from 'effect'
import type { BrowserWindow } from 'electron'

const Bounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
})

type Bounds = typeof Bounds.Type

const WindowState = Schema.Struct({
  bounds: Bounds,
  maximized: Schema.Boolean,
  fullScreen: Schema.Boolean,
})

type WindowState = typeof WindowState.Type

const StoredWindowState = Schema.fromJsonString(WindowState)

const decodeState = Schema.decodeUnknownOption(StoredWindowState)
const encodeState = Schema.encodeSync(StoredWindowState)

const titleBar = { height: 40, reachable: 80 }

const overlap = (start: number, length: number, otherStart: number, otherLength: number) =>
  Math.min(start + length, otherStart + otherLength) - Math.max(start, otherStart)

const reaches = (bounds: Bounds, area: Bounds) =>
  overlap(bounds.x, bounds.width, area.x, area.width) >= titleBar.reachable &&
  overlap(bounds.y, titleBar.height, area.y, area.height) > 0

const within = (start: number, length: number, areaStart: number, areaLength: number) =>
  Math.min(Math.max(start, areaStart), areaStart + areaLength - length)

const fitted = (bounds: Bounds, area: Bounds) => {
  const width = Math.round(Math.min(bounds.width, area.width))
  const height = Math.round(Math.min(bounds.height, area.height))

  return {
    x: Math.round(within(bounds.x, width, area.x, area.width)),
    y: Math.round(within(bounds.y, height, area.y, area.height)),
    width,
    height,
  }
}

const placedBounds = (bounds: Bounds, workAreas: ReadonlyArray<Bounds>) => {
  const area = workAreas.find((candidate) => reaches(bounds, candidate))

  return area === undefined ? null : fitted(bounds, area)
}

const warn = (message: string, error: unknown) => Effect.runSync(Effect.logWarning(message, error))

const windowStateFile = (directory: string) => {
  const path = join(directory, 'window-state.json')

  return {
    read: (): WindowState | null => {
      try {
        return Option.getOrNull(decodeState(readFileSync(path, 'utf8')))
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          warn('Could not read the desktop window state', error)
        }

        return null
      }
    },
    write: (state: WindowState) => {
      try {
        writeFileSync(path, encodeState(state), { mode: 0o600 })
      } catch (error) {
        warn('Could not save the desktop window state', error)
      }
    },
  }
}

type ClosingWindow = Pick<
  BrowserWindow,
  'isVisible' | 'isMinimized' | 'getNormalBounds' | 'isMaximized' | 'isFullScreen'
>

type ShownWindow = Pick<BrowserWindow, 'maximize' | 'show' | 'setFullScreen'>

const defaultBounds = { width: 1280, height: 840 }

export const windowPlacement = (directory: string | null, workAreas: ReadonlyArray<Bounds>) => {
  const file = directory === null ? null : windowStateFile(directory)
  const saved = file?.read() ?? null

  return {
    bounds: (saved && placedBounds(saved.bounds, workAreas)) ?? defaultBounds,
    capture: (window: ClosingWindow) => {
      if (file && (window.isVisible() || window.isMinimized())) {
        file.write({
          bounds: window.getNormalBounds(),
          maximized: window.isMaximized(),
          fullScreen: window.isFullScreen(),
        })
      }
    },
    show: (window: ShownWindow) => {
      if (saved?.maximized) {
        window.maximize()
      }

      window.show()

      if (saved?.fullScreen) {
        window.setFullScreen(true)
      }
    },
  }
}

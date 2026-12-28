import { lstatSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

import type { CommandSample } from '../captured-checks.ts'
import type { RunReport } from './test-run.ts'

type Sample = CommandSample | (RunReport & { readonly source: 'standalone' })

const limit = 128
const weekMs = 7 * 24 * 60 * 60 * 1000

export const takeSampleDirectory = () => {
  const directory = process.env.VALIDATION_SAMPLE_DIR

  if (directory !== undefined) {
    Reflect.deleteProperty(process.env, 'VALIDATION_SAMPLE_DIR')
  }

  return directory
}

const privateDirectory = (directory: string) => {
  const stats = lstatSync(directory)
  const age = Date.now() - stats.birthtimeMs

  return (
    stats.isDirectory() &&
    stats.uid === process.getuid?.() &&
    (stats.mode & 0o777) === 0o700 &&
    age >= 0 &&
    age < weekMs
  )
}

const reserveSample = (directory: string, data: string) => {
  const count = readdirSync(directory).length

  for (let index = count; index < limit; index += 1) {
    try {
      writeFileSync(join(directory, `validation-${String(index)}.json`), data, {
        flag: 'wx',
        mode: 0o600,
      })

      return
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        return
      }
    }
  }
}

export const saveSample = (directory: string | undefined, start: number, report: Sample) => {
  if (!directory || !isAbsolute(directory) || process.env.CI) {
    return
  }

  try {
    if (!privateDirectory(directory)) {
      return
    }

    const destination = realpathSync.native(directory)
    const checkout = realpathSync.native(join(import.meta.dirname, '../..'))

    if (destination === checkout || destination.startsWith(checkout + sep)) {
      return
    }

    const data = JSON.stringify({
      startedAtMs: Math.round(performance.timeOrigin + start),
      ...report,
    })

    if (Buffer.byteLength(data) > 8192) {
      return
    }

    reserveSample(destination, data)
  } catch {
    return
  }
}

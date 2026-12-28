import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

import type { CommandSample } from '../captured-checks.ts'
import type { RunReport } from './test-run.ts'

type Sample = CommandSample | (RunReport & { readonly source: 'standalone' })

const limit = 128
const weekMs = 7 * 24 * 60 * 60 * 1000
const byteLimit = 8192

export const takeSampleDirectory = () => {
  const directory = process.env.VALIDATION_SAMPLE_DIR

  if (directory !== undefined) {
    Reflect.deleteProperty(process.env, 'VALIDATION_SAMPLE_DIR')
  }

  return directory
}

const directoryIdentity = (directory: string) => {
  const stats = lstatSync(directory, { bigint: true })
  const age = Date.now() - Number(stats.birthtimeMs)

  if (
    !stats.isDirectory() ||
    Number(stats.uid) !== process.getuid?.() ||
    (stats.mode & 0o777n) !== 0o700n ||
    age < 0 ||
    age >= weekMs
  ) {
    return undefined
  }

  return `${String(stats.dev)}:${String(stats.ino)}`
}

const privatePermissions = () => {
  const flags = process.platform === 'darwin' ? '-ldne' : '-ldn'

  const result = Bun.spawnSync(['/bin/ls', flags, '.'], {
    env: { LC_ALL: 'C' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return (
    result.exitCode === 0 &&
    result.stderr.length === 0 &&
    /^drwx------[.@]?\s[^\n]+\n$/u.test(result.stdout.toString())
  )
}

const reserveSample = (data: Buffer) => {
  const count = readdirSync('.').length

  for (let index = count; index < limit; index += 1) {
    try {
      writeFileSync(`validation-${String(index)}.json`, data, {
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

const writeInDirectory = (directory: string, expected: string) => {
  const checkout = realpathSync.native(join(import.meta.dirname, '../..'))

  process.chdir(directory)

  const destination = realpathSync.native('.')

  if (
    directoryIdentity('.') !== expected ||
    destination === checkout ||
    destination.startsWith(checkout + sep) ||
    !privatePermissions()
  ) {
    return
  }

  const data = readFileSync(0)

  if (data.length > 0 && data.length <= byteLimit) {
    reserveSample(data)
  }
}

export const saveSample = (directory: string | undefined, start: number, report: Sample) => {
  if (!directory || !isAbsolute(directory) || process.env.CI) {
    return
  }

  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return
  }

  try {
    const identity = directoryIdentity(directory)

    if (identity === undefined) {
      return
    }

    const data = JSON.stringify({
      startedAtMs: Math.round(performance.timeOrigin + start),
      ...report,
    })

    if (Buffer.byteLength(data) > byteLimit) {
      return
    }

    Bun.spawnSync([process.execPath, '--no-env-file', import.meta.path, directory, identity], {
      cwd: import.meta.dirname,
      env: {},
      stdin: Buffer.from(data),
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: 2000,
    })
  } catch {
    return
  }
}

if (import.meta.main) {
  const [directory, identity] = process.argv.slice(2)

  if (directory && identity) {
    writeInDirectory(directory, identity)
  }
}

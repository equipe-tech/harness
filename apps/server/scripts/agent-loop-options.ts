import { Array as Arr } from 'effect'

import type { CellWorkerVariant } from './agent-loop-runtime.ts'
import type { ToolVariant } from './agent-loop-tools.ts'

const known = new Set([
  '--tool',
  '--cell-worker',
  '--cold-resume',
  '--resume',
  '--threads',
  '--turns',
  '--calls-per-run',
  '--window',
  '--tabs',
  '--snapshot-dir',
  '--checkpoints',
  '--call-checkpoints',
])

const flags = new Map<string, string>()

for (const [name, value] of Arr.chunksOf(Bun.argv.slice(2), 2)) {
  if (!known.has(name)) {
    throw new Error(`Unknown argument ${name}. Use ${[...known].join(', ')}.`)
  }

  if (!value || value.startsWith('--')) {
    throw new Error(`Expected an option and a value, got ${name}`)
  }

  if (flags.has(name)) {
    throw new Error(`Duplicate option: ${name}`)
  }

  flags.set(name, value)
}

const positive = (name: string, fallback?: number) => {
  const text = flags.get(name)
  const value = text === undefined ? fallback : Number(text)

  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} needs a positive integer`)
  }

  return value
}

const choice = <A extends string>(name: string, options: readonly [A, ...ReadonlyArray<A>]) => {
  const text = flags.get(name) ?? options[0]
  const value = options.find((option) => option === text)

  if (value === undefined) {
    throw new Error(`${name} must be one of ${options.join(', ')}`)
  }

  return value
}

export const variant = choice<ToolVariant>('--tool', ['code-mode', 'simulated'])
export const cellWorker = choice<CellWorkerVariant>('--cell-worker', ['source', 'bundled'])
export const coldResume = flags.has('--cold-resume')
export const resume = flags.get(coldResume ? '--cold-resume' : '--resume')
export const concurrency = flags.has('--threads') ? positive('--threads') : undefined

if (coldResume) {
  for (const flag of flags.keys()) {
    if (!['--cold-resume', '--tool', '--cell-worker'].includes(flag)) {
      throw new Error(`--cold-resume measures one turn and cannot be combined with ${flag}`)
    }
  }
}

if (Bun.isStandaloneExecutable && cellWorker === 'bundled') {
  throw new Error('The standalone benchmark uses embedded workers. Omit --cell-worker.')
}

export const turns = coldResume
  ? 1
  : positive('--turns', concurrency === undefined && resume === undefined ? 6400 : undefined)

export const callsPerRun = positive('--calls-per-run', 1)
export const windowSize = positive('--window', 20)
export const tabCount = flags.has('--tabs') ? positive('--tabs') : undefined
export const snapshotDirectory = flags.get('--snapshot-dir')

if (
  concurrency !== undefined &&
  (callsPerRun !== 1 ||
    tabCount !== undefined ||
    flags.has('--checkpoints') ||
    flags.has('--call-checkpoints') ||
    flags.has('--window'))
) {
  throw new Error(
    '--threads measures all warm turns with one call each, no tabs and no checkpoints',
  )
}

const defaultCheckpoints = [100, 200, 400, 800, 1600, 3200, 6400]
const defaultCallCheckpoints = [50, 100, 200, 400, 800, 1600, 3200]

export const checkpoints = new Set([
  ...(flags.get('--checkpoints')?.split(',').map(Number) ??
    (resume === undefined ? defaultCheckpoints : [])),
  turns,
])

export const callCheckpoints = new Set(
  callsPerRun === 1
    ? []
    : [
        ...(flags.get('--call-checkpoints')?.split(',').map(Number) ?? defaultCallCheckpoints),
        callsPerRun,
      ].filter((call) => call <= callsPerRun),
)

import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { spawnMeasured, TestRun } from './test-run.ts'
import { waitingMessage, withTestSlot } from './test-slot.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-test-slot-'))

const holder = (file: string) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { withTestSlot } from ${JSON.stringify(join(import.meta.dirname, 'test-slot.ts'))}
       import { TestRun } from ${JSON.stringify(join(import.meta.dirname, 'test-run.ts'))}
       await withTestSlot(new TestRun('all'), async () => {
         console.log('held', performance.timeOrigin + performance.now())
         await new Response(Bun.stdin.stream()).text()
         console.log('released', performance.timeOrigin + performance.now())
       }, { file: ${JSON.stringify(file)} })`,
    ],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
  )

const nextOutput = async (child: ReturnType<typeof holder>) => {
  const reader = child.stdout.getReader()

  const { value } = await reader.read()

  reader.releaseLock()

  return new TextDecoder().decode(value)
}

const nextTime = async (child: ReturnType<typeof holder>, event: string) => {
  const [name, time] = (await nextOutput(child)).trim().split(' ')

  expect(name).toBe(event)

  return Number(time)
}

const isBusy = (file: string) => {
  using slot = new Database(file)

  try {
    slot.run('BEGIN EXCLUSIVE')

    return false
  } catch {
    return true
  }
}

const queued = join(directory, 'queued')
const killed = join(directory, 'killed')

let active: ReturnType<typeof holder>
let abandoned: ReturnType<typeof holder>
let waiter: ReturnType<typeof holder>
let waiterOutput = ''

beforeAll(async () => {
  active = holder(queued)

  abandoned = holder(killed)

  await Promise.all([nextTime(active, 'held'), nextTime(abandoned, 'held')])

  waiter = holder(queued)

  waiterOutput = await nextOutput(waiter)
})

afterAll(async () => {
  active.kill('SIGKILL')

  abandoned.kill('SIGKILL')

  waiter.kill('SIGKILL')

  await rm(directory, { recursive: true, force: true })
})

test('a full run starts anyway when its longest wait ends', async () => {
  let now = 100
  const metrics = new TestRun('all', () => now)

  const slotWasBusy = await withTestSlot(metrics, async () => isBusy(queued), {
    file: queued,
    longestWait: 500,
    pause: async () => {
      now += 250
    },
  })

  expect(slotWasBusy).toBe(true)

  expect(metrics).toMatchObject({ slot: 'timeout', waitMs: 500 })
})

test('only contention and the spawned child contribute to their separate clocks', async () => {
  const file = join(directory, 'measured')
  using holderSlot = new Database(file, { create: true })

  holderSlot.run('BEGIN EXCLUSIVE')

  let now = 100
  const metrics = new TestRun('core', () => now)
  const child = Promise.withResolvers<number>()

  const pause = async () => {
    now += 250

    holderSlot.run('ROLLBACK')
  }

  const result = await withTestSlot(
    metrics,
    async () => {
      now += 40

      const { exited } = spawnMeasured(() => ({ exited: child.promise }), metrics)

      expect(metrics.exit).toBeNull()

      now += 23

      child.resolve(7)

      const code = await exited

      now += 80

      return code
    },
    { file, pause },
  )

  expect(result).toBe(7)

  expect(metrics.summary(true)).toMatchObject({
    slot: 'waited',
    waitMs: 250,
    testMs: 23,
    totalMs: 393,
    residualMs: 120,
    outcome: 'failed',
    exit: 7,
  })
})

test('a full run starts only after the run of another process releases the slot', async () => {
  expect(waiterOutput).toBe(`${waitingMessage}\n`)

  void active.stdin.end()

  const released = await nextTime(active, 'released')

  expect(await nextTime(waiter, 'held')).toBeGreaterThan(released)
})

test('a killed run leaves the slot free', async () => {
  expect(isBusy(killed)).toBe(true)

  abandoned.kill('SIGKILL')

  await abandoned.exited

  expect(isBusy(killed)).toBe(false)
})

test('a failed wait records contention without claiming acquisition or swallowing the error', async () => {
  const file = join(directory, 'interrupted')
  using held = new Database(file, { create: true })

  held.run('BEGIN EXCLUSIVE')

  let now = 100
  const metrics = new TestRun('core', () => now)
  const cause = new Error('wait interrupted')

  const waiting = withTestSlot(metrics, async () => 0, {
    file,
    pause: async () => {
      now += 50

      throw cause
    },
  })

  expect(await waiting.catch((error: unknown) => error)).toBe(cause)

  expect(metrics.summary(false)).toMatchObject({
    slot: 'error',
    waitMs: 50,
    outcome: 'error',
    totalMs: 50,
    residualMs: 0,
    testMs: null,
    exit: null,
  })
})

test('an error opening the slot does not claim a free or skipped slot', async () => {
  const path = join(directory, 'not-a-directory')

  await Bun.write(path, '')

  const metrics = new TestRun('core', () => 40)

  const result = withTestSlot(metrics, async () => 0, { file: join(path, 'slot') })

  expect(await result.catch((error: unknown) => error)).toBeInstanceOf(Error)

  expect(metrics.summary(false)).toMatchObject({
    slot: 'error',
    waitMs: 0,
    outcome: 'error',
    exit: null,
  })
})

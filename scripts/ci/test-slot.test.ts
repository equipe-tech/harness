import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { waitingMessage, withTestSlot } from './test-slot.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-test-slot-'))

const holder = (file: string) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { withTestSlot } from ${JSON.stringify(join(import.meta.dirname, 'test-slot.ts'))}
       await withTestSlot(async () => {
         console.log('held', performance.timeOrigin + performance.now())
         await new Response(Bun.stdin.stream()).text()
         console.log('released', performance.timeOrigin + performance.now())
       }, ${JSON.stringify(file)})`,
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
  const slotWasBusy = await withTestSlot(async () => isBusy(queued), queued, 0)

  expect(slotWasBusy).toBe(true)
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

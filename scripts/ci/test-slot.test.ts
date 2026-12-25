import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { withTestSlot } from './test-slot.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-test-slot-'))

const holder = (file: string) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { withTestSlot } from ${JSON.stringify(join(import.meta.dirname, 'test-slot.ts'))}
       await withTestSlot(async () => {
         console.log('held')
         await new Response(Bun.stdin.stream()).text()
         console.log('released')
       }, ${JSON.stringify(file)})`,
    ],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
  )

const held = async (child: ReturnType<typeof holder>) => {
  const reader = child.stdout.getReader()

  const { value } = await reader.read()

  reader.releaseLock()

  expect(new TextDecoder().decode(value)).toContain('held')
}

const queued = join(directory, 'queued')
const killed = join(directory, 'killed')

let active: ReturnType<typeof holder>
let abandoned: ReturnType<typeof holder>

beforeAll(async () => {
  active = holder(queued)

  abandoned = holder(killed)

  await Promise.all([held(active), held(abandoned)])
})

afterAll(async () => {
  active.kill('SIGKILL')

  abandoned.kill('SIGKILL')

  await rm(directory, { recursive: true, force: true })
})

test('a full run starts anyway when its longest wait ends', async () => {
  expect(await withTestSlot(async () => 'started', queued, 0)).toBe('started')
})

test('a full run starts only after the run of another process releases the slot', async () => {
  const order: Array<string> = []

  const waiting = withTestSlot(async () => {
    order.push('second run')
  }, queued)

  order.push('first run ends')

  void active.stdin.end()

  await waiting

  expect(order).toEqual(['first run ends', 'second run'])
})

test('a killed run leaves the slot free', async () => {
  abandoned.kill('SIGKILL')

  await abandoned.exited

  expect(await withTestSlot(async () => 'started', killed)).toBe('started')
})

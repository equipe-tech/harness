import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { manualSchedule } from './manual-schedule.fixture.ts'
import { launchRuntime } from './packaged-runtime.ts'

const start = async (afterReady: string) => {
  const resources = await mkdtemp(join(tmpdir(), 'desktop-runtime-'))

  const server = join(resources, 'harness-server')
  const clock = manualSchedule()
  const failures = new Array<string>()

  await Bun.write(server, `#!/bin/sh\necho "desktop:\\"$$\\""\n${afterReady}\n`)

  await chmod(server, 0o755)

  const runtime = launchRuntime(() => failures.push('failed'), resources, clock.schedule)

  const pid = Number(await runtime.profile())

  return {
    ...clock,
    failures,
    runtime,
    running: () => process.kill(pid, 0),
    [Symbol.asyncDispose]: () => rm(resources, { recursive: true, force: true }),
  }
}

const busy = 'exec sleep 60'

test('quitting during a history update stops a busy server after one second without a failure', async () => {
  await using server = await start(busy)

  const stopped = server.runtime.stop(true, false)

  server.advance(999)

  expect(server.running()).toBe(true)

  server.advance(1)

  expect(await stopped).toBe(true)

  expect(server.failures).toEqual([])
})

test('quitting at any other time gives a busy server ten seconds and reports the forced stop', async () => {
  await using server = await start(busy)

  const stopped = server.runtime.stop(false, false)

  server.advance(9999)

  expect(server.running()).toBe(true)

  server.advance(1)

  expect(await stopped).toBe(false)
})

test('only a quit by the user asks the server to hold its runs', async () => {
  const heard = 'read -r line\ntest "$line" = quit'

  await using quit = await start(heard)

  await using failed = await start(heard)

  expect(await quit.runtime.stop(false, true)).toBe(true)

  expect(await failed.runtime.stop(false, false)).toBe(false)
})

test('an update that fails while quitting reports the failure', async () => {
  await using server = await start('read -r line\nexit 1')

  expect(await server.runtime.stop(true, false)).toBe(false)
})

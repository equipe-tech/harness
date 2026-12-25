import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, watch } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = join(import.meta.dirname, 'process-guard.fixture.ts')

const runner = `
const { guardProcesses } = await import(${JSON.stringify(fixture)})
const guard = guardProcesses(process.argv[1])
const child = Bun.spawn(['/bin/sh', '-c', 'sleep 600 & echo ready; wait'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'ignore'],
})
guard.watch(child)
await Bun.write(Bun.stderr, String(child.pid))
await child.exited
`

let parent = ''
let home = ''
let group: number | undefined
let output = ''

const isRunning = (id: number) => {
  try {
    return process.kill(-id, 0)
  } catch {
    return false
  }
}

beforeAll(async () => {
  parent = await mkdtemp(join(tmpdir(), 'harness-process-guard-'))

  home = join(parent, 'home')

  await mkdir(home)

  const removed = Promise.withResolvers<void>()

  const watcher = watch(parent, () => {
    if (!existsSync(home)) {
      removed.resolve()
    }
  })

  const child = Bun.spawn([process.execPath, '-e', runner, home], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stderr = child.stderr.getReader()
  const stdout = child.stdout.getReader()
  const decoder = new TextDecoder()

  const started = Number(decoder.decode((await stderr.read()).value))

  if (!Number.isSafeInteger(started) || started <= 1) {
    throw new Error('The runner did not report a process group.')
  }

  group = started

  output = decoder.decode((await stdout.read()).value)

  child.kill('SIGKILL')

  await child.exited

  while (!(await stdout.read()).done) {
    output += 'unexpected output'
  }

  if (existsSync(home)) {
    await removed.promise
  }

  watcher.close()
})

afterAll(async () => {
  if (group !== undefined && isRunning(group)) {
    process.kill(-group, 'SIGKILL')
  }

  await rm(parent, { recursive: true, force: true })
})

test('a killed test runner leaves no process group or home directory', () => {
  expect(output).toBe('ready\n')

  expect(group !== undefined && isRunning(group)).toBe(false)

  expect(existsSync(home)).toBe(false)
})

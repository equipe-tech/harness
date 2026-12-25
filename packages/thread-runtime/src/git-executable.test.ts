import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { makeGitSpawner } from './git-executable.ts'

let root = ''
let selection = ''

const at = (path: string) => join(root, path)

const link = async (path: string, target: string) => {
  await mkdir(dirname(at(path)), { recursive: true })

  await symlink(target, at(path))
}

const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

const launcher = () => at('system/git')

const direct = (tools: string) => `${at(tools)}/usr/bin/git, sdk of ${tools}`

const select = async (tools: string) => {
  await symlink(at(tools), at('next'))

  await rename(at('next'), at('selected'))

  selection = tools
}

type Probe = NonNullable<Parameters<typeof makeGitSpawner>[1]>

const probeSelection: Probe = async ([tool, action]) => {
  if (tool === at('apple/xcode-select')) {
    return at(selection)
  }

  return action === '--find' ? `${at(selection)}/usr/bin/git\n` : `SDKROOT=sdk of ${selection}\0`
}

const heldProbes = () => {
  const held: Array<{
    readonly command: Array<string>
    readonly options: Parameters<Probe>[1]
    readonly answer: (output: string | undefined) => void
  }> = []

  const probe: Probe = (command, options) => {
    const { promise, resolve } = Promise.withResolvers<string | undefined>()

    held.push({ command, options, answer: resolve })

    return promise
  }

  return { held, probe }
}

const gitRunner = (probe?: Probe) => {
  const spawnGit = makeGitSpawner(
    {
      launcher: at('system/git'),
      developerDirectory: undefined,
      selectedDirectory: at('selected'),
      xcodeSelect: at('apple/xcode-select'),
      xcrun: at('apple/xcrun'),
    },
    probe,
  )

  return async (path = at('system')) => {
    const child = spawnGit(
      ['-c', 'echo "$(command -v "$0")${SDKROOT:+, }$SDKROOT${DEVELOPER_DIR:+, pinned}"'],
      {
        cwd: root,
        env: { PATH: `${path}:/usr/bin:/bin` },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
      },
    )

    const output = await child.stdout.text()

    await settle()

    return output.trim()
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-git-executable-'))

  for (const path of ['system/git', 'old/usr/bin/git', 'new/usr/bin/git']) {
    await link(path, '/bin/sh')
  }

  await select('old')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test('locates git with the developer tools while calls go through the launcher', async () => {
  for (const path of ['apple/xcode-select', 'apple/xcrun']) {
    await link(path, join(import.meta.dirname, 'fixtures/developer-tools'))
  }

  const run = gitRunner()

  expect(await run()).toBe(launcher())

  let output = await run()

  while (output === launcher()) {
    output = await run()
  }

  expect(output).toBe(direct('old'))
})

test('keeps another git that comes first on PATH', async () => {
  const run = gitRunner(probeSelection)

  await link('user/git', '/bin/sh')

  await run()

  expect(await run()).toBe(direct('old'))

  expect(await run(at('user'))).toBe(at('user/git'))
})

test('follows a change of the selected developer tools', async () => {
  const run = gitRunner(probeSelection)

  await run()

  expect(await run()).toBe(direct('old'))

  await select('new')

  expect(await run()).toBe(launcher())

  expect(await run()).toBe(direct('new'))
})

test('keeps the git of the newer selection when an older lookup finishes last', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  const answer = async (from: number, outputs: Array<string>) => {
    outputs.forEach((output, index) => held[from + index]?.answer(output))

    await run()
  }

  await run()

  await answer(0, [at('old')])

  await select('new')

  await run()

  await answer(3, [at('new')])

  await answer(4, [at('new/usr/bin/git'), 'SDKROOT=sdk of new\0'])

  expect(await run()).toBe(direct('new'))

  await answer(1, [at('old/usr/bin/git'), 'SDKROOT=sdk of old\0'])

  expect(await run()).toBe(direct('new'))
})

test('returns to the launcher when the located git disappears', async () => {
  const run = gitRunner(probeSelection)

  await run()

  expect(await run()).toBe(direct('old'))

  await rm(at('old/usr'), { recursive: true })

  expect(await run()).toBe(launcher())
})

test('leaves the answer to the launcher without developer tools', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  held[0]?.answer(undefined)

  await run()

  expect(await run()).toBe(launcher())

  expect(held.map(({ command }) => command)).toEqual([[at('apple/xcode-select'), '--print-path']])
})

test('takes git and its environment from the selection that started the lookup', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  held[0]?.answer(at('old'))

  await run()

  expect(held.slice(1).map(({ options }) => options.env.DEVELOPER_DIR)).toEqual([
    at('old'),
    at('old'),
  ])
})

test('gives up when the developer tools change before the lookup reads them', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  held[0]?.answer(at('new'))

  await run()

  expect(held).toHaveLength(1)
})

test('stops a lookup when the selected developer tools change', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  await select('new')

  await run()

  expect(held.map(({ options }) => options.signal.aborted)).toEqual([true, false])
})

test('looks again after a failed lookup, but not on every call', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  held[0]?.answer(undefined)

  for (let call = 0; call < 10; call++) {
    await run()
  }

  expect(held).toHaveLength(1)

  for (let call = 0; call < 100; call++) {
    await run()
  }

  expect(held).toHaveLength(2)
})

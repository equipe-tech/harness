import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { makeGitSpawner } from './git-executable.ts'

let root = ''
let selection = ''

const at = (path: string) => join(root, path)

const program = async (path: string, script: string) => {
  await mkdir(dirname(at(path)), { recursive: true })

  await writeFile(at(path), `#!/bin/sh\n${script}\n`)

  await chmod(at(path), 0o755)
}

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
    readonly answer: (output: string | undefined) => void
  }> = []

  const probe: Probe = (command) => {
    const { promise, resolve } = Promise.withResolvers<string | undefined>()

    held.push({ command, answer: resolve })

    return promise
  }

  return { held, probe }
}

const gitRunner = (probe?: Probe) => {
  const spawnGit = makeGitSpawner(
    {
      launcher: at('system/git'),
      selected: at('selected'),
      xcodeSelect: at('apple/xcode-select'),
      xcrun: at('apple/xcrun'),
    },
    probe,
  )

  return async (path = at('system')) => {
    const child = spawnGit(['--version'], {
      cwd: root,
      env: { PATH: `${path}:/usr/bin:/bin` },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })

    return (await child.stdout.text()).trim()
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-git-executable-'))

  await program('system/git', 'echo launcher')

  await program('old/usr/bin/git', 'echo "old git, $SDKROOT"')

  await program('new/usr/bin/git', 'echo "new git, $SDKROOT"')

  await select('old')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test('locates git with the developer tools while calls go through the launcher', async () => {
  await program('apple/xcode-select', 'exit 0')

  await program(
    'apple/xcrun',
    `if [ "$1" = --find ]; then echo '${at('old/usr/bin/git')}'; exit; fi\nSDKROOT='sdk of old' exec "$@"`,
  )

  const run = gitRunner()

  expect(await run()).toBe('launcher')

  let output = await run()

  while (output === 'launcher') {
    output = await run()
  }

  expect(output).toBe('old git, sdk of old')
})

test('keeps another git that comes first on PATH', async () => {
  const run = gitRunner(probeSelection)

  await program('user/git', 'echo user git')

  await run()

  expect(await run()).toBe('old git, sdk of old')

  expect(await run(at('user'))).toBe('user git')
})

test('follows a change of the selected developer tools', async () => {
  const run = gitRunner(probeSelection)

  await run()

  expect(await run()).toBe('old git, sdk of old')

  await select('new')

  expect(await run()).toBe('launcher')

  expect(await run()).toBe('new git, sdk of new')
})

test('keeps the git of the newer selection when an older lookup finishes last', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  const answer = async (from: number, outputs: Array<string>) => {
    outputs.forEach((output, index) => held[from + index]?.answer(output))

    await run()
  }

  await run()

  await answer(0, ['old'])

  await select('new')

  await run()

  await answer(3, ['new'])

  await answer(4, [at('new/usr/bin/git'), 'SDKROOT=sdk of new\0'])

  expect(await run()).toBe('new git, sdk of new')

  await answer(1, [at('old/usr/bin/git'), 'SDKROOT=sdk of old\0'])

  expect(await run()).toBe('new git, sdk of new')
})

test('returns to the launcher when the located git disappears', async () => {
  const run = gitRunner(probeSelection)

  await run()

  expect(await run()).toBe('old git, sdk of old')

  await rm(at('old/usr'), { recursive: true })

  expect(await run()).toBe('launcher')
})

test('leaves the answer to the launcher without developer tools', async () => {
  const { held, probe } = heldProbes()
  const run = gitRunner(probe)

  await run()

  held[0]?.answer(undefined)

  await run()

  expect(await run()).toBe('launcher')

  expect(held.map(({ command }) => command)).toEqual([[at('apple/xcode-select'), '--print-path']])
})

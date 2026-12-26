import { beforeAll, expect, test } from 'bun:test'
import { mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let exitCode: number
let remaining: Array<string>

beforeAll(async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'browser-profile-'))

  const fixture = join(scratch.path, 'direct.test.ts')
  const browser = import.meta.resolve('./browser.test-utils.ts')

  await Bun.write(
    fixture,
    `import { test } from 'bun:test'
    import { sharedBrowserPage } from ${JSON.stringify(browser)}

    const open = sharedBrowserPage()

    test('failed browser test', async () => {
      await open()
      await Bun.write(${JSON.stringify(join(scratch.path, 'opened'))}, 'ready')
      throw new Error('intentional failure')
    })`,
  )

  const child = Bun.spawn([process.execPath, 'test', fixture], {
    cwd: join(import.meta.dirname, '../../..'),
    detached: true,
    env: { ...process.env, TMPDIR: scratch.path },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const deadline = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }, 30_000)

  try {
    exitCode = await child.exited
  } finally {
    clearTimeout(deadline)
  }

  remaining = (await readdir(scratch.path)).toSorted()
})

test('a failed direct browser test leaves no Chrome profile in its temporary directory', () => {
  expect(exitCode).toBe(1)
  expect(remaining).toEqual(['direct.test.ts', 'opened'])
})

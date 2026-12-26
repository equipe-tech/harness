import { beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let exitCode: number
let profileParent: string
let scratchPath: string
let profileRemains: boolean
let remaining: Array<string>

beforeAll(async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'direct-'))

  const fixture = join(scratch.path, 'direct.test.ts')
  const browser = import.meta.resolve('./browser.test-utils.ts')
  const marker = join(scratch.path, 'opened')

  await Bun.write(
    fixture,
    `import { test } from 'bun:test'
    import { realpath } from 'node:fs/promises'
    import { dirname } from 'node:path'
    import { sharedBrowserPage, waitFor } from ${JSON.stringify(browser)}

    const open = sharedBrowserPage()

    test('failed browser test', async () => {
      const page = await open()
      await page.navigate('chrome://version/')
      if (!(await waitFor(page, 'document.getElementById("profile_path")?.textContent'))) {
        throw new Error('Chrome did not show its profile path')
      }
      const path = await page.evaluate('document.getElementById("profile_path").textContent')
      await Bun.write(${JSON.stringify(marker)}, dirname(await realpath(path)))
      throw new Error('intentional failure')
    })`,
  )

  const child = Bun.spawn([process.execPath, 'test', fixture], {
    cwd: join(import.meta.dirname, '../../..'),
    detached: true,
    env: { ...process.env, TMPDIR: scratch.path, MAC_CHROMIUM_TMPDIR: scratch.path },
    stdout: 'ignore',
    stderr: 'pipe',
  })

  const deadline = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }, 30_000)

  let output: string

  try {
    output = await new Response(child.stderr).text()

    exitCode = await child.exited
  } finally {
    clearTimeout(deadline)
  }

  if (!(await Bun.file(marker).exists())) {
    throw new Error(output)
  }

  const profile = await Bun.file(marker).text()

  scratchPath = await realpath(scratch.path)

  profileParent = dirname(profile)

  profileRemains = existsSync(profile)

  remaining = (await readdir(scratch.path)).toSorted()
})

test('a failed direct browser test leaves no Chrome profile in its temporary directory', () => {
  expect(exitCode).toBe(1)
  expect(profileParent).toBe(scratchPath)
  expect(profileRemains).toBe(false)
  expect(remaining).toEqual(['direct.test.ts', 'opened'])
})

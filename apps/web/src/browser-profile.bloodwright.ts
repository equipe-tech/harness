import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test } from 'bloodwright-core/runner'

let exitCode: number | null
let errors = ''
let opened: string
let profiles: ReadonlyArray<string>
let remaining: ReadonlyArray<string>

const failingSpec = (scratch: string, marker: string) => `
  import { readdir, writeFile } from 'node:fs/promises'
  import { test } from ${JSON.stringify(import.meta.resolve('bloodwright-core/runner'))}

  test('failed browser test', async ({ page }) => {
    await page.goto('data:text/html,<title>opened</title>')
    const entries = await readdir(${JSON.stringify(scratch)})
    const profiles = entries.filter((name) => name.startsWith('bloodwright-'))
    await writeFile(${JSON.stringify(marker)}, [await page.title(), ...profiles].join('\\n'))
    throw new Error('intentional failure')
  })
`

const runFailingSpec = async (root: string) => {
  const scratch = join(root, 'tmp')
  const spec = join(root, 'direct.test.ts')
  const marker = join(root, 'opened')

  await mkdir(scratch)

  await writeFile(spec, failingSpec(scratch, marker))

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../scripts/bloodwright-run.ts', import.meta.url)), spec],
    {
      env: {
        ...process.env,
        BLOODWRIGHT_TIMEOUT: '10000',
        BLOODWRIGHT_WORKERS: '1',
        MAC_CHROMIUM_TMPDIR: scratch,
        TMPDIR: scratch,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )

  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors += String(chunk)
  })

  exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)

    child.once('close', resolve)
  })

  const written = await readFile(marker, 'utf8').catch((error: unknown) => {
    throw new Error(`The runner exited with ${exitCode} before the test ran: ${errors}`, {
      cause: error,
    })
  })

  const lines = written.split('\n')

  opened = lines[0] ?? ''

  profiles = lines.slice(1)

  remaining = await readdir(scratch)
}

test.beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'direct-'))

  try {
    await runFailingSpec(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed direct browser test leaves no browser profile in its temporary directory', () => {
  expect(exitCode).toBe(1)
  expect(errors).toContain('intentional failure')
  expect(opened).toBe('opened')
  expect(profiles).toHaveLength(1)
  expect(remaining.filter((name) => name.startsWith('bloodwright-'))).toEqual([])
  expect(remaining).toEqual([])
})

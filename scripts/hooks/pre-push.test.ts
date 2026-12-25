import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { waitingMessage } from '../ci/test-slot.ts'

const hook = join(import.meta.dirname, 'pre-push.ts')

let repository = ''
let exitCode: number | null = null
let output = ''
let startedSuites: ReadonlyArray<string> = []
let deletion: ReturnType<typeof Bun.spawnSync>

const git = async (...args: ReadonlyArray<string>) => {
  const child = Bun.spawn(
    ['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
    { cwd: repository, stdout: 'ignore', stderr: 'inherit' },
  )

  expect(await child.exited).toBe(0)
}

beforeAll(async () => {
  repository = await mkdtemp(join(tmpdir(), 'harness-pre-push-'))

  const started = join(repository, 'started.txt')

  await mkdir(join(repository, 'scripts/hooks'), { recursive: true })

  await mkdir(join(repository, 'scripts/ci'), { recursive: true })

  await appendFile(started, '')

  await writeFile(join(repository, 'scripts/hooks/secret-scan.ts'), '')

  await writeFile(join(repository, 'scripts/verify.sh'), 'exit 0\n')

  await writeFile(
    join(repository, 'scripts/ci/run-tests.ts'),
    `import { appendFileSync } from 'node:fs'
const suite = process.argv[2]
appendFileSync(${JSON.stringify(started)}, suite + '\\n')
console.log(${JSON.stringify(waitingMessage)})
process.exitCode = suite === 'core' ? 7 : 0
`,
  )

  await git('init', '--quiet')

  await git('commit', '--quiet', '--no-gpg-sign', '--allow-empty', '--message', 'fixture')

  const child = Bun.spawn([process.execPath, hook], {
    cwd: repository,
    env: { ...process.env, HK_FROM_REF: '', HK_TO_REF: '' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  })

  output = await child.stdout.text()

  exitCode = await child.exited

  deletion = Bun.spawnSync([
    process.execPath,
    hook,
    '--from-ref=2b397d350000000000000000000000000000000a',
    `--to-ref=${'0'.repeat(40)}`,
  ])

  startedSuites = (await readFile(started, 'utf8')).split('\n').filter((suite) => suite !== '')
})

afterAll(() => rm(repository, { recursive: true, force: true }))

test('a failed core suite rejects the push before the browser suite starts', () => {
  expect(startedSuites).toEqual(['core'])

  expect(exitCode).toBe(1)
})

test('a suite that waits for another run says so before the results', () => {
  const [first] = output.split('\n')

  expect(first).toBe(waitingMessage)
})

test('a push that only deletes a remote branch passes without running checks', () => {
  expect({
    exitCode: deletion.exitCode,
    stdout: String(deletion.stdout),
    stderr: String(deletion.stderr),
  }).toEqual({ exitCode: 0, stdout: '', stderr: '' })
})

import { beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const hook = fileURLToPath(new URL('./pre-push.ts', import.meta.url))

let deletion: ReturnType<typeof Bun.spawnSync>

beforeAll(() => {
  deletion = Bun.spawnSync([
    process.execPath,
    hook,
    '--from-ref=2b397d350000000000000000000000000000000a',
    '--to-ref=0000000000000000000000000000000000000000',
  ])
})

test('a push that only deletes a remote branch passes without running checks', () => {
  expect({
    exitCode: deletion.exitCode,
    stdout: String(deletion.stdout),
    stderr: String(deletion.stderr),
  }).toEqual({ exitCode: 0, stdout: '', stderr: '' })
})

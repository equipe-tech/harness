import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

const readOptions = (...options: ReadonlyArray<string>) => {
  const { exitCode, stderr } = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, 'agent-loop-options.ts'), ...options],
    { timeout: 30_000 },
  )

  return { exitCode, error: stderr.toString() }
}

const results: Array<ReturnType<typeof readOptions>> = []

beforeAll(() => {
  results.push(
    readOptions('--tool', 'simulated', '--turn', '10'),
    readOptions('--tool', 'simulated', '--turns', '10'),
  )
})

test('the agent loop benchmark refuses an option it does not know', () => {
  expect(results).toEqual([
    { exitCode: 1, error: expect.stringContaining('Unknown argument --turn.') },
    { exitCode: 0, error: '' },
  ])
})

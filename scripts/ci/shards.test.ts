import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assignShards, parseDurations } from './shards.ts'

test('assigns the slowest files to the least loaded shards deterministically', () => {
  const durations = parseDurations(
    JSON.stringify({
      'a.test.ts': 10_000,
      'b.test.ts': 7000,
      'c.test.ts': 5000,
      'd.test.ts': 3000,
    }),
  )

  expect(assignShards(['d.test.ts', 'b.test.ts', 'a.test.ts', 'c.test.ts'], durations, 2)).toEqual([
    ['a.test.ts', 'd.test.ts'],
    ['b.test.ts', 'c.test.ts'],
  ])
})

test('gives every planned shard a file even when recorded durations are zero', () => {
  const durations = parseDurations(
    JSON.stringify({
      'slow.test.ts': 50_000,
      'zero-1.test.ts': 0,
      'zero-2.test.ts': 0,
    }),
  )

  expect(assignShards(['zero-2.test.ts', 'slow.test.ts', 'zero-1.test.ts'], durations, 3)).toEqual([
    ['slow.test.ts'],
    ['zero-1.test.ts'],
    ['zero-2.test.ts'],
  ])
})

const reportOf = (...files: ReadonlyArray<string>) =>
  `<testsuites>${files.map((file) => `<testcase file="${file}" />`).join('')}</testsuites>`

const prove = async (index: string, report: string | undefined, total = '2') => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-shards-'))

  try {
    await writeFile(join(directory, 'selection.txt'), 'x.test.ts\ny.test.ts\nz.test.ts\n')

    if (report !== undefined) {
      await writeFile(join(directory, 'report.xml'), report)
    }

    const child = Bun.spawn(
      [process.execPath, 'scripts/ci/shards.ts', 'prove', directory, index, total],
      { stdout: 'pipe', stderr: 'pipe' },
    )

    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])

    return { exitCode, stdout, stderr }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('shards prove', () => {
  let results: ReadonlyArray<Awaited<ReturnType<typeof prove>>> = []

  beforeAll(async () => {
    results = await Promise.all([
      prove('1', reportOf('x.test.ts', 'z.test.ts')),
      prove('2', reportOf('y.test.ts')),
      prove('1', reportOf('x.test.ts')),
      prove('1', undefined),
      prove('4', undefined, '4'),
    ])
  })

  test('accepts a shard only when its report covers every file assigned to it', () => {
    const [complete, neighbor, partial, absent, idle] = results

    expect(complete).toMatchObject({
      exitCode: 0,
      stdout: 'Shard 1/2 ran all 2 assigned files.\n',
    })

    expect(neighbor?.exitCode).toBe(0)
    expect(partial?.exitCode).toBe(1)
    expect(partial?.stderr).toContain('Shard 1/2 did not run:\nz.test.ts')
    expect(absent?.exitCode).toBe(1)
    expect(absent?.stderr).toContain('Shard 1/2 did not run:\nx.test.ts\nz.test.ts')

    expect(idle).toMatchObject({ exitCode: 0, stdout: 'Shard 4/4 ran all 0 assigned files.\n' })
  })
})

const record = async (selection: string) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-shards-'))

  try {
    await writeFile(join(directory, 'selection.txt'), selection)

    await writeFile(
      join(directory, 'report.xml'),
      '<testsuites><testsuite file="x.test.ts" time="1.5"></testsuite></testsuites>',
    )

    const child = Bun.spawn([process.execPath, 'scripts/ci/shards.ts', 'record', directory], {
      stdout: 'ignore',
      stderr: 'pipe',
    })

    const [exitCode, stderr] = await Promise.all([child.exited, child.stderr.text()])

    return { exitCode, stderr }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('shards record', () => {
  let results: ReadonlyArray<Awaited<ReturnType<typeof record>>> = []

  beforeAll(async () => {
    results = await Promise.all([record('x.test.ts\ny.test.ts\n'), record('x.test.ts\n')])
  })

  test('refuses to record durations when a downloaded shard is missing', () => {
    const [shard, suite] = results

    expect(shard?.exitCode).toBe(1)
    expect(shard?.stderr).toContain('miss:\ny.test.ts')
    expect(suite?.exitCode).toBe(1)
    expect(suite?.stderr).toContain('\napps/web/src/App.drop.test.ts\n')
  })
})

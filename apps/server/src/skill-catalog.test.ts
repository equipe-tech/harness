import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { skillCatalog } from './skill-catalog.ts'
import { listSkills } from './skills.ts'

let root = ''

const write = async (base: string, entry: string, description: string, flag?: string) => {
  await mkdir(join(base, '.agents', 'skills', entry), { recursive: true })

  await writeFile(
    join(base, '.agents', 'skills', entry, 'SKILL.md'),
    [
      '---',
      `name: ${entry}`,
      `description: ${JSON.stringify(description)}`,
      ...(flag === undefined ? [] : [`disable-model-invocation: ${flag}`]),
      '---',
      'Body',
    ].join('\n'),
  )
}

const directories = (name: string) => ({
  project: join(root, name, 'project'),
  home: join(root, name, 'home'),
})

const run = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(FileSystem.FileSystem, use).pipe(Effect.provide(BunServices.layer)),
  )

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-skill-catalog-'))

  const flags = directories('flags')

  await write(flags.project, 'deploy', 'Project deploy', 'true')

  await write(flags.home, 'deploy', 'Personal deploy')

  await write(flags.project, 'quoted', 'Invalid flag', '"yes"')

  await write(flags.project, 'kept', 'Explicit false', 'false')

  await write(flags.home, 'escaped', 'Fix <a> & "b"')

  await write(flags.home, 'verbose', 'd'.repeat(1100))

  const bulk = directories('bulk')

  await Promise.all(
    Array.from({ length: 40 }, (_, index) =>
      write(bulk.home, `bulk-${String(index).padStart(2, '0')}`, 'b'.repeat(1000)),
    ),
  )
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

test('lists skills by their flag and hides a personal skill behind an opted-out project skill', async () => {
  const { project, home } = directories('flags')

  const [catalog, listed] = await run((fs) =>
    Effect.all([skillCatalog(fs, project, home), listSkills(fs, project, home)]),
  )

  expect(listed.map(({ name, source }) => `${source}:${name}`)).toEqual([
    'Project:deploy',
    'Project:kept',
    'Project:quoted',
    'Personal:deploy',
    'Personal:escaped',
    'Personal:verbose',
  ])

  expect(catalog.match(/<name>[^<]*<\/name>/gu)).toEqual([
    '<name>kept</name>',
    '<name>escaped</name>',
    '<name>verbose</name>',
  ])

  expect(catalog).toContain('<description>Fix &lt;a&gt; &amp; &quot;b&quot;</description>')
  expect(catalog).toContain(`<description>${'d'.repeat(1023)}…</description>`)
})

test('stops the catalog at 32 KiB and counts the skills that it leaves out', async () => {
  const { project, home } = directories('bulk')

  const catalog = await run((fs) => skillCatalog(fs, project, home))

  const listed = catalog.match(/<skill>/gu)?.length ?? 0
  const block = catalog.slice(catalog.indexOf('  <skill>'), catalog.indexOf('</available_skills>'))

  expect(listed).toBeGreaterThan(0)
  expect(listed).toBeLessThan(40)
  expect(block.length).toBeLessThanOrEqual(32 * 1024)
  expect(block.length + block.length / listed).toBeGreaterThan(32 * 1024)

  expect(catalog.endsWith(`</available_skills>\n${40 - listed} more skills are not listed.`)).toBe(
    true,
  )
})

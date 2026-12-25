#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '../..')
const durationsPath = join(import.meta.dirname, 'test-durations.json')

type Durations = ReadonlyMap<string, number>

const parseJsonEntries = (
  text: string,
  expected: string,
): ReadonlyArray<readonly [string, unknown]> => {
  const parsed: unknown = JSON.parse(text)

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object of ${expected}`)
  }

  return Object.entries(parsed)
}

export const parseDurations = (text: string): Durations => {
  const durations = new Map<string, number>()

  for (const [file, value] of parseJsonEntries(text, 'file durations')) {
    if (file.length === 0) {
      throw new Error('Duration key must be a non-empty string')
    }

    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`Duration for ${file} must be a non-negative integer`)
    }

    durations.set(file, value)
  }

  return durations
}

export const readDurations = async () => parseDurations(await readFile(durationsPath, 'utf8'))

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)

  return Math.max(1, sorted[Math.floor(sorted.length / 2)] ?? 1)
}

export const assignShards = (
  files: ReadonlyArray<string>,
  durations: Durations,
  count: number,
): ReadonlyArray<ReadonlyArray<string>> => {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`The shard count must be a positive integer, received ${String(count)}`)
  }

  const fallback = median([...durations.values()])

  const weighted = files
    .map((file) => ({ file, weight: durations.get(file) ?? fallback }))
    .toSorted((left, right) => right.weight - left.weight || compareText(left.file, right.file))

  const shards = Array.from({ length: count }, () => ({ files: new Array<string>(), load: 0 }))

  for (const { file, weight } of weighted) {
    const target = shards.reduce((lightest, shard) => {
      if (lightest.files.length === 0 && shard.files.length > 0) {
        return lightest
      }

      if (shard.files.length === 0 && lightest.files.length > 0) {
        return shard
      }

      if (shard.load !== lightest.load) {
        return shard.load < lightest.load ? shard : lightest
      }

      return shard.files.length < lightest.files.length ? shard : lightest
    })

    target.files.push(file)

    target.load += weight
  }

  return shards.map((shard) => shard.files)
}

const testsuiteTag = /<testsuite\b([^>]*)>/gu

const fileAttribute = /\bfile="([^"]+)"/u

const timeAttribute = /\btime="([\d.]+)"/u

const lineAttribute = /\bline="/u

const testcase = /<testcase\b[^>]*\bfile="([^"]+)"/gu

const filesOfReport = (xml: string): ReadonlySet<string> =>
  new Set([...xml.matchAll(testcase)].flatMap((match) => (match[1] ? [match[1]] : [])))

const durationsOfReport = (xml: string): Durations => {
  const durations = new Map<string, number>()

  for (const match of xml.matchAll(testsuiteTag)) {
    const attributes = match[1]

    if (attributes === undefined || lineAttribute.test(attributes)) {
      continue
    }

    const file = fileAttribute.exec(attributes)?.[1]
    const seconds = timeAttribute.exec(attributes)?.[1]

    if (file === undefined || seconds === undefined) {
      continue
    }

    durations.set(file, (durations.get(file) ?? 0) + Math.round(Number(seconds) * 1000))
  }

  return durations
}

const lines = (text: string) => text.split('\n').filter((line) => line !== '')

const usage = 'Usage: shards.ts prove <results> <index> <total> | record <directory>'

const prove = async (results: string, index: string, total: string) => {
  const selection = lines(await readFile(join(results, 'selection.txt'), 'utf8'))

  const assigned = assignShards(selection, await readDurations(), Number(total))[Number(index) - 1]

  if (assigned === undefined) {
    throw new Error(`Shard ${index} is outside 1..${total}`)
  }

  const report = Bun.file(join(results, 'report.xml'))

  const ran = filesOfReport((await report.exists()) ? await report.text() : '')

  const missing = assigned.filter((file) => !ran.has(file))

  if (missing.length > 0) {
    throw new Error(`Shard ${index}/${total} did not run:\n${missing.join('\n')}`)
  }

  process.stdout.write(
    `Shard ${index}/${total} ran all ${String(assigned.length)} assigned files.\n`,
  )
}

const record = async (directory: string) => {
  const recorded = new Map<string, number>()
  const selected = new Set<string>()

  for await (const path of new Bun.Glob('**/selection.txt').scan({ cwd: directory })) {
    for (const file of lines(await readFile(join(directory, path), 'utf8'))) {
      selected.add(file)
    }
  }

  for await (const path of new Bun.Glob('**/report.xml').scan({ cwd: directory })) {
    for (const [file, duration] of durationsOfReport(
      await readFile(join(directory, path), 'utf8'),
    )) {
      recorded.set(file, (recorded.get(file) ?? 0) + duration)
    }
  }

  if (recorded.size === 0) {
    throw new Error(`No shard reports under ${directory}`)
  }

  for (const file of (await readDurations()).keys()) {
    if (existsSync(join(root, file))) {
      selected.add(file)
    }
  }

  const missing = [...selected].filter((file) => !recorded.has(file))

  if (missing.length > 0) {
    throw new Error(`The shard reports under ${directory} miss:\n${missing.join('\n')}`)
  }

  await writeFile(
    durationsPath,
    `${JSON.stringify(
      Object.fromEntries([...recorded].toSorted(([left], [right]) => compareText(left, right))),
      undefined,
      2,
    )}\n`,
  )

  process.stdout.write(`Recorded ${String(recorded.size)} file durations.\n`)
}

const main = async ([command, directory, index, total]: ReadonlyArray<string>) => {
  if (command === 'prove' && directory && index && total) {
    await prove(directory, index, total)
  } else if (command === 'record' && directory) {
    await record(directory)
  } else {
    throw new Error(usage)
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}

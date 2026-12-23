#!/usr/bin/env bun
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const durationsPath = join(import.meta.dirname, 'test-durations.json')

export type Durations = ReadonlyMap<string, number>

type PlannedSelections = ReadonlyMap<string, ReadonlyArray<string>>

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

export const parsePlan = (text: string): PlannedSelections => {
  const plan = new Map<string, ReadonlyArray<string>>()

  for (const [suite, files] of parseJsonEntries(text, 'planned suite selections')) {
    if (suite.length === 0) {
      throw new Error('Plan suite key must be a non-empty string')
    }

    if (
      !Array.isArray(files) ||
      !files.every((file): file is string => typeof file === 'string' && file.length > 0)
    ) {
      throw new Error(`Plan for ${suite} must be an array of non-empty file paths`)
    }

    plan.set(suite, files)
  }

  return plan
}

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)

  return Math.max(1, sorted[Math.floor(sorted.length / 2)] ?? 1)
}

export const chooseShardCount = (
  files: ReadonlyArray<string>,
  durations: Durations,
  maxShards: number,
  targetShardMs: number,
): number => {
  if (!Number.isInteger(maxShards) || maxShards < 1) {
    throw new Error(
      `The maximum shard count must be a positive integer, received ${String(maxShards)}`,
    )
  }

  if (!Number.isFinite(targetShardMs) || targetShardMs <= 0) {
    throw new Error(`The target shard duration must be positive, received ${String(targetShardMs)}`)
  }

  if (files.length === 0) {
    return 0
  }

  if (maxShards === 1 || files.length === 1) {
    return 1
  }

  const fallback = median([...durations.values()])
  let totalMs = 0

  for (const file of files) {
    totalMs += durations.get(file) ?? fallback
  }

  return Math.max(1, Math.min(maxShards, files.length, Math.ceil(totalMs / targetShardMs)))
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
    const target = shards.reduce((lightest, shard) =>
      shard.load < lightest.load ? shard : lightest,
    )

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

type ShardResult = {
  readonly suite: string
  readonly selection: ReadonlyArray<string>
  readonly report: string | undefined
}

const coverageGaps = (
  shards: ReadonlyArray<ShardResult>,
  planned?: PlannedSelections,
): ReadonlyArray<string> => {
  const gaps: Array<string> = []

  if (planned !== undefined) {
    for (const [suite, selection] of planned) {
      const members = shards.filter((shard) => shard.suite === suite)

      if (selection.length === 0) {
        if (members.some((shard) => shard.selection.length > 0)) {
          gaps.push(`${suite}: shards ran files that were not planned`)
        }

        continue
      }

      if (members.length === 0) {
        gaps.push(`${suite}: planned ${String(selection.length)} file(s) but no shard ran`)

        continue
      }

      const expectedKey = selection.join('\n')

      if (members.some((shard) => shard.selection.join('\n') !== expectedKey)) {
        gaps.push(`${suite}: the shards disagree with the planned selection`)
      }

      const ran = new Set(members.flatMap((shard) => [...filesOfReport(shard.report ?? '')]))

      for (const file of selection) {
        if (!ran.has(file)) {
          gaps.push(`${suite}: no shard ran ${file}`)
        }
      }
    }

    for (const suite of new Set(shards.map((shard) => shard.suite))) {
      if (!planned.has(suite)) {
        gaps.push(`${suite}: unexpected shard result outside the plan`)
      }
    }

    return gaps
  }

  for (const suite of new Set(shards.map((shard) => shard.suite))) {
    const members = shards.filter((shard) => shard.suite === suite)
    const selections = new Set(members.map((shard) => shard.selection.join('\n')))

    if (selections.size !== 1) {
      gaps.push(`${suite}: the shards disagree on the selection`)
    }

    const ran = new Set(members.flatMap((shard) => [...filesOfReport(shard.report ?? '')]))

    for (const file of members[0]?.selection ?? []) {
      if (!ran.has(file)) {
        gaps.push(`${suite}: no shard ran ${file}`)
      }
    }
  }

  return gaps
}

const lines = (text: string) => text.split('\n').filter((line) => line !== '')

const readShards = async (directory: string): Promise<ReadonlyArray<ShardResult>> => {
  const results: Array<ShardResult> = []

  for await (const path of new Bun.Glob('*/*/selection.txt').scan({ cwd: directory })) {
    const shardDirectory = join(directory, dirname(path))
    const report = Bun.file(join(shardDirectory, 'report.xml'))

    results.push({
      suite: basename(shardDirectory).replace(/-\d+$/u, ''),
      selection: lines(await Bun.file(join(directory, path)).text()),
      report: (await report.exists()) ? await report.text() : undefined,
    })
  }

  return results
}

const readPlan = async (directory: string): Promise<PlannedSelections | undefined> => {
  for await (const path of new Bun.Glob('*/*/plan.json').scan({ cwd: directory })) {
    return parsePlan(await Bun.file(join(directory, path)).text())
  }

  return undefined
}

const usage =
  'Usage: shards.ts pick <selection> <index> <total> | prove <directory> | record <directory>'

const main = async ([command, ...args]: ReadonlyArray<string>) => {
  if (command === 'pick') {
    const [selection, index, total] = args

    if (selection === undefined || index === undefined || total === undefined) {
      throw new Error(usage)
    }

    const shards = assignShards(
      lines(await readFile(selection, 'utf8')),
      parseDurations(await readFile(durationsPath, 'utf8')),
      Number(total),
    )

    const files = shards[Number(index) - 1]

    if (files === undefined) {
      throw new Error(`Shard ${index} is outside 1..${total}`)
    }

    process.stdout.write(files.map((file) => `${file}\n`).join(''))

    return
  }

  const [directory] = args

  if (directory === undefined) {
    throw new Error(usage)
  }

  const shards = await readShards(directory)

  if (command === 'prove') {
    const planned = await readPlan(directory)

    if (shards.length === 0 && planned === undefined) {
      throw new Error(`No shard results under ${directory}`)
    }

    const gaps = coverageGaps(shards, planned)

    if (gaps.length > 0) {
      throw new Error(`Shard coverage is incomplete:\n${gaps.join('\n')}`)
    }

    if (planned !== undefined) {
      for (const [suite, selection] of planned) {
        process.stdout.write(
          selection.length === 0
            ? `${suite}: 0 selected files (skipped)\n`
            : `${suite}: every one of the ${String(selection.length)} selected files ran\n`,
        )
      }

      return
    }

    for (const suite of new Set(shards.map((shard) => shard.suite))) {
      process.stdout.write(
        `${suite}: every one of the ${String(shards.find((shard) => shard.suite === suite)?.selection.length)} selected files ran\n`,
      )
    }

    return
  }

  if (shards.length === 0) {
    throw new Error(`No shard results under ${directory}`)
  }

  if (command === 'record') {
    const recorded = new Map<string, number>()

    for (const shard of shards) {
      for (const [file, duration] of durationsOfReport(shard.report ?? '')) {
        recorded.set(file, (recorded.get(file) ?? 0) + duration)
      }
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

    return
  }

  throw new Error(usage)
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}

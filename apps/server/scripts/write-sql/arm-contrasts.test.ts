import { expect, test } from 'bun:test'

import { summarizeRuns } from './arm-contrasts.ts'
import { balancedBlocks } from './balanced-blocks.ts'

const insertMs = {
  product: 100,
  'product-repeat': 101,
  unhinted: 90,
  'no-indexes': 50,
  'no-triggers': 40,
  neither: 10,
}

const runs = balancedBlocks()

const lines = runs.map(({ block, position, arm }) => {
  const phase = {
    measures: {
      insert: { total_ms: insertMs[arm] + block * 1000 + (arm === 'neither' ? block : 0) },
    },
    wal_frames: null,
  }

  return {
    trace: 'trace',
    arm,
    block,
    position,
    settings: {},
    engine: {},
    pragmas: {},
    workload: {},
    phases: { cold: phase, warm: phase },
    equivalence: { divergent_tables: arm === 'neither' ? ['projection'] : [] },
  }
})

const text = (values: ReadonlyArray<object>) =>
  values.map((value) => JSON.stringify(value)).join('\n')

test('every arm visits each position once and follows each other arm once', () => {
  const positions = new Set(runs.map(({ position, arm }) => `${position} ${arm}`))

  const neighbors = new Set(
    runs.flatMap(({ block, arm }, index) => {
      const next = runs[index + 1]

      return next?.block === block ? [`${arm} ${next.arm}`] : []
    }),
  )

  expect([positions.size, neighbors.size]).toEqual([36, 30])
})

test('contrasts compare arms inside a block and give the interaction its sign', () => {
  const { warm, divergent_tables: divergent } = summarizeRuns(text(lines))
  const contrasts = warm.total_ms.insert?.contrasts

  expect(contrasts).toMatchObject({
    noise: { median: 1, min: 1, max: 1, blocks_above_zero: 6 },
    hint_removal: { median: -10, blocks_above_zero: 0 },
    indexes_with_triggers: { median: 40 },
    indexes_without_triggers: { median: 26.5, min: 24, max: 29 },
    triggers_with_indexes: { median: 50 },
    triggers_without_indexes: { median: 36.5 },
    interaction: { median: 13.5, min: 11, max: 16, blocks_above_zero: 6 },
  })

  expect(divergent.neither).toEqual(['projection'])
})

test('a missing run or a second trace stops the summary', () => {
  expect(() => summarizeRuns(text(lines.slice(1)))).toThrow('36 planned runs')

  expect(() =>
    summarizeRuns(text(lines.map((line, index) => (index === 0 ? { ...line, trace: 'b' } : line)))),
  ).toThrow('mix traces')
})

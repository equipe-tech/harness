import type { UsageCost, UsageEntry, UsageReport } from '@harness/contracts/usage-report'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { UsageHistory } from './usage-history.ts'

const wave = (value: number, seed: number) =>
  0.5 + 0.5 * Math.sin(value * (0.7 + seed * 0.23) + seed * 2.1) * Math.cos(value * 0.31 + seed)

const lines = [
  {
    source: 'Harness',
    provider: 'Claude',
    model: 'claude-opus-5-6',
    project: '/work/harness',
    size: 14,
  },
  {
    source: 'Harness',
    provider: 'Claude',
    model: 'claude-sonnet-5-6',
    project: '/work/serra-corretora',
    size: 4,
  },
  { source: 'Harness', provider: 'Codex', model: 'gpt-6.2-sol', project: '/work/harness', size: 9 },
  {
    source: 'Harness',
    provider: 'Codex',
    model: 'gpt-6.3-astra',
    project: '/work/vetor-jurimetria',
    size: 3,
  },
  {
    source: 'Outside',
    provider: 'Claude',
    model: 'claude-opus-5-6',
    project: '/work/profittex',
    size: 3,
  },
  { source: 'Outside', provider: 'Codex', model: 'gpt-6-luna', project: '/work/dotfiles', size: 1 },
  {
    source: 'Outside',
    provider: 'Codex',
    model: 'local-model',
    project: '/work/dotfiles',
    size: 0.4,
  },
] as const

const rates = new Map<string, UsageCost>(
  Object.entries({
    'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'gpt-6.3-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  }),
)

const million = 1_000_000

const previewEntries = (slot: number, start: number, end: number): ReadonlyArray<UsageEntry> =>
  lines.map(({ size, ...line }, seed) => {
    const amount =
      size * wave(Math.floor(start / 3_600_000) / 24, seed) * ((end - start) / 86_400_000)

    const rate = rates.get(line.model)

    const tokens = {
      input: Math.round(amount * 0.017 * million),
      output: Math.round(amount * 0.008 * million),
      cacheRead: Math.round(amount * 0.944 * million),
      cacheWrite: Math.round(amount * 0.031 * million),
    }

    return {
      ...line,
      slot,
      responses: Math.round(amount * 11),
      tokens,
      ...(rate && {
        cost: {
          input: (tokens.input * rate.input) / million,
          output: (tokens.output * rate.output) / million,
          cacheRead: (tokens.cacheRead * rate.cacheRead) / million,
          cacheWrite: (tokens.cacheWrite * rate.cacheWrite) / million,
        },
      }),
    }
  })

export const previewUsageHistory = (now: number) =>
  Layer.succeed(UsageHistory, {
    observer: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    report: ({ starts, end }) => {
      const days = Math.ceil((end - starts[0]) / 86_400_000)

      return Effect.succeed({
        entries: starts.flatMap((start, slot) =>
          start > now ? [] : previewEntries(slot, start, starts[slot + 1] ?? end),
        ),
        sessions: [
          { source: 'Harness', providers: ['Claude'], count: days * 4 },
          { source: 'Harness', providers: ['Codex'], count: days * 3 },
          { source: 'Harness', providers: ['Claude', 'Codex'], count: days },
          { source: 'Outside', providers: ['Claude'], count: days },
          { source: 'Outside', providers: ['Codex'], count: days * 2 },
        ],
        pricedAt: now,
      } satisfies UsageReport)
    },
  })

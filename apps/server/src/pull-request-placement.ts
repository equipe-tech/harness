import type { PullRequestStack } from '@harness/contracts/pull-request'

import { layerOf } from './pull-request-node.ts'
import type { PullRequestRecord } from './pull-request-node.ts'
import type { PullRequestAlias } from './pull-request-query.ts'
import { inferredChain, nativeChain } from './pull-request-stack.ts'

export type AliasResult = {
  readonly alias: PullRequestAlias
  readonly records: ReadonlyArray<PullRequestRecord> | null
}

type NativeStack = NonNullable<PullRequestRecord['stack']>

const aliasKey = (kind: PullRequestAlias['kind'], value: string | number) => `${kind}:${value}`

const entriesOf = (stack: NativeStack) =>
  stack.entries.nodes.flatMap((entry) =>
    entry === null || entry.pullRequest === null
      ? []
      : [{ position: entry.position, number: entry.pullRequest.number }],
  )

const stackOf = (
  records: ReadonlyArray<PullRequestRecord>,
  placed: Omit<PullRequestStack, 'layers'>,
): PullRequestStack | null => {
  const [bottom, next, ...rest] = records.map(layerOf)

  return bottom === undefined || next === undefined
    ? null
    : { ...placed, layers: [bottom, next, ...rest] }
}

export const stackPlacement = (defaultBranch: string, infer: boolean) => {
  const answers = new Map<string, ReadonlyArray<PullRequestRecord>>()
  const byNumber = new Map<number, PullRequestRecord>()
  const asked = new Set<string>()

  const remember = (records: ReadonlyArray<PullRequestRecord>) => {
    for (const record of records) {
      byNumber.set(record.number, record)
    }
  }

  const add = (results: ReadonlyArray<AliasResult>) => {
    for (const { alias, records } of results) {
      const key = aliasKey(alias.kind, alias.value)

      asked.add(key)

      if (records !== null) {
        answers.set(key, records)

        remember(records)
      }
    }
  }

  const neighbors = (kind: 'heads' | 'bases') => (branch: string) => {
    const key = aliasKey(kind, branch)

    return (
      answers.get(key)?.filter((record) => record.state === 'OPEN' && !record.isCrossRepository) ??
      (asked.has(key) ? [] : undefined)
    )
  }

  const inferred = (record: PullRequestRecord) =>
    infer && record.state === 'OPEN' && !record.isCrossRepository
      ? inferredChain(
          record,
          { withHead: neighbors('heads'), withBase: neighbors('bases') },
          defaultBranch,
        )
      : null

  const wanted = (records: ReadonlyArray<PullRequestRecord>) => {
    const chains = records.flatMap((record) => (record.stack ? [] : [inferred(record)]))

    const numbers = records
      .flatMap((record) => (record.stack ? entriesOf(record.stack) : []))
      .flatMap(({ number }) =>
        byNumber.has(number) || asked.has(aliasKey('numbers', number)) ? [] : [number],
      )

    const wants = {
      numbers: [...new Set(numbers)],
      heads: [...new Set(chains.flatMap((chain) => chain?.missingHeads ?? []))],
      bases: [...new Set(chains.flatMap((chain) => chain?.missingBases ?? []))],
    }

    return wants.numbers.length + wants.heads.length + wants.bases.length === 0 ? null : wants
  }

  const placeNative = (record: PullRequestRecord, stack: NativeStack) => {
    const chain = nativeChain(
      record.number,
      { size: stack.size, entries: entriesOf(stack) },
      (number) => byNumber.get(number),
    )

    const trunk = chain?.layers.find(({ state }) => state === 'OPEN')

    return {
      record,
      native: chain,
      stack:
        chain === null
          ? null
          : stackOf(chain.layers, {
              source: 'Native',
              number: stack.number,
              base: stack.baseRefName,
              position: chain.position,
            }),
      usesQueue: record.isMergeQueueEnabled || trunk?.isMergeQueueEnabled === true,
    }
  }

  const placeInferred = (record: PullRequestRecord) => {
    const chain = inferred(record)?.chain ?? null
    const bottom = chain?.layers[0]

    return {
      record,
      native: null,
      stack:
        chain === null || bottom === undefined
          ? null
          : stackOf(chain.layers, {
              source: 'Inferred',
              base: bottom.baseRefName,
              position: chain.position,
            }),
      usesQueue: record.isMergeQueueEnabled,
    }
  }

  const place = (record: PullRequestRecord) =>
    record.stack ? placeNative(record, record.stack) : placeInferred(record)

  return { add, remember, wanted, place }
}

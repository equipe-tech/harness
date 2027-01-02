import type { MessageMatch, MessageSource } from '@harness/contracts/message-search'

import { phraseBonus, prefixQuality } from './message-match.ts'

const day = 24 * 60 * 60 * 1000
const recencyHalfLife = 14 * day
const userBoost = 1.35
const pinnedBoost = 0.15
const settledPenalty = 0.15

export type SearchableThread = {
  readonly id: MessageMatch['thread']
  readonly last: number
  readonly activeAt: number | null
  readonly pinned: boolean
  readonly settled: boolean
}

type GradedMessage = {
  readonly thread: SearchableThread
  readonly sequence: number
  readonly source: MessageSource
  readonly sentAt: number | null
  readonly text: string
  readonly quality: number
  readonly offset: number
}

const isLater = (left: GradedMessage, right: GradedMessage) =>
  (left.sentAt ?? 0) > (right.sentAt ?? 0) ||
  (left.sentAt === right.sentAt && left.sequence > right.sequence)

const isBetter = (next: GradedMessage, current: GradedMessage) =>
  next.source === current.source ? isLater(next, current) : next.source === 'User'

export const collectBest = () => {
  const best = new Map<string, { message: GradedMessage; hits: number }>()

  return {
    add: (message: GradedMessage) => {
      const { id } = message.thread
      const current = best.get(id)

      if (current === undefined || message.quality > current.message.quality) {
        best.set(id, { message, hits: 1 })
      } else if (message.quality === current.message.quality) {
        current.hits += 1

        if (isBetter(message, current.message)) {
          current.message = message
        }
      }
    },
    found: () => Array.from(best.values()),
  }
}

const threadUse = ({ activeAt, pinned, settled }: SearchableThread, now: number) => {
  const recency = activeAt === null ? 0 : 0.5 ** (Math.max(0, now - activeAt) / recencyHalfLife)

  return 1 + recency + (pinned ? pinnedBoost : 0) - (settled ? settledPenalty : 0)
}

const tierOf = (quality: number) =>
  quality >= 1 + phraseBonus ? 2 : quality >= prefixQuality ? 1 : 0

export const rankMessages = (
  found: ReturnType<ReturnType<typeof collectBest>['found']>,
  now: number,
) =>
  found
    .map((entry) => ({
      ...entry,
      tier: tierOf(entry.message.quality),
      score:
        (1 + Math.log2(1 + entry.hits)) *
        threadUse(entry.message.thread, now) *
        (entry.message.source === 'User' ? userBoost : 1),
    }))
    .sort(
      (left, right) =>
        right.tier - left.tier ||
        right.message.quality - left.message.quality ||
        right.score - left.score ||
        (right.message.sentAt ?? 0) - (left.message.sentAt ?? 0),
    )

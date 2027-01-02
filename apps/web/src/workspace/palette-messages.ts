import { messageTokens } from '@harness/contracts/message-query'
import { searchedText } from '@harness/contracts/message-search'
import type { MessageMatch } from '@harness/contracts/message-search'
import type { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { FoundMessages } from '../queries/SearchMessages.ts'
import { queryWords } from './palette-ranking.ts'
import type { FoldedText } from './palette-ranking.ts'

type Found = AsyncResult.AsyncResult<typeof FoundMessages.Type, WorkspaceError>

const messageRows = 10
const phraseQuality = 1.25

const isSearchable = (query: string) => messageTokens(query).long.length > 0

export type MessageSearchStatus = 'Settled' | 'Searching' | 'Failed'

export const messageSearchStatus = (typed: string, result: Found): MessageSearchStatus => {
  const query = searchedText(typed)

  if (!isSearchable(query)) {
    return 'Settled'
  }

  if (AsyncResult.isFailure(result)) {
    return result.waiting ? 'Searching' : 'Failed'
  }

  return AsyncResult.isSuccess(result) && result.value.query === query ? 'Settled' : 'Searching'
}

const isRelated = (typed: string, found: string) =>
  typed === found || typed.startsWith(found) || found.startsWith(typed)

export const shownMessages = (
  typed: string,
  result: Found,
  listed: ReadonlyMap<string, ThreadSummary>,
  titles: ReadonlyMap<string, FoldedText>,
) => {
  const query = searchedText(typed)

  if (
    !AsyncResult.isSuccess(result) ||
    !isSearchable(query) ||
    !isRelated(query.toLowerCase(), result.value.query.toLowerCase())
  ) {
    return []
  }

  const phrase = queryWords(query).join(' ')

  const addsToTitle = ({ thread, quality }: MessageMatch) => {
    const title = titles.get(thread)

    return title === undefined || (quality >= phraseQuality && !title.title.includes(phrase))
  }

  const { query: found, matches } = result.value

  return matches
    .filter(addsToTitle)
    .flatMap((match) => {
      const thread = listed.get(match.thread)

      return thread ? [{ thread, found, match }] : []
    })
    .slice(0, messageRows)
}

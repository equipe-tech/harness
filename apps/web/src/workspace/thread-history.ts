import { ThreadId } from '@harness/contracts/ids'
import { Context, Option, Schema, Stream } from 'effect'

import type { RememberThread } from './remember-thread.ts'

export const ThreadHistory = Context.Reference<Stream.Stream<ThreadId | null>>(
  'workspace/ThreadHistory',
  { defaultValue: () => Stream.never },
)

export const threadOfUrl = (href: string) =>
  Option.getOrNull(Schema.decodeUnknownOption(ThreadId)(new URL(href).searchParams.get('thread')))

export const threadEntry = (href: string, id: ThreadId) => {
  if (threadOfUrl(href) === id) {
    return null
  }

  const url = new URL(href)

  url.searchParams.set('thread', id)

  return url.href
}

export const threadHistoryChange = (
  href: string,
  { id, replace, commitFrom }: Parameters<typeof RememberThread.make>[0],
) => {
  const entry = threadEntry(href, id)

  if (commitFrom !== undefined) {
    return entry === null
      ? { replace: threadEntry(href, commitFrom), push: href }
      : { replace: null, push: null }
  }

  return replace === true ? { replace: entry, push: null } : { replace: null, push: entry }
}

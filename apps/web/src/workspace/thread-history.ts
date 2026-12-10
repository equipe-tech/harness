import { ThreadId } from '@harness/contracts/ids'
import { Context, Option, Schema, Stream } from 'effect'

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

import { MessageMatch, MessageSearch } from '@harness/contracts/message-search'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import type { Duration } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export const FoundMessages = Schema.Struct({
  query: Schema.String,
  matches: Schema.Array(MessageMatch),
})

export class SearchMessages extends Query.Service<SearchMessages>()('workspace/SearchMessages', {
  args: { query: MessageSearch.fields.query },
  success: FoundMessages,
  error: WorkspaceError,
  staleTime: '10 seconds',
  idleTimeToLive: '1 minute',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ query }) =>
          requireServerSupport(client.SearchMessages({ query })).pipe(
            Effect.catchIf(
              ({ reason }) => reason === 'ServerOutdated',
              () => Effect.succeed([]),
            ),
            Effect.map((matches) => ({ query, matches })),
          ),
    ),
  )
}

export const messageSearchDebounce: Duration.Input = '120 millis'

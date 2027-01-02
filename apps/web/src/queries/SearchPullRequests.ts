import {
  PullRequestMatches,
  SearchPullRequests as SearchPullRequestsRequest,
} from '@harness/contracts/pull-request-search'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { Duration } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class SearchPullRequests extends Query.Service<SearchPullRequests>()(
  'workspace/SearchPullRequests',
  {
    args: SearchPullRequestsRequest.fields,
    success: PullRequestMatches,
    error: WorkspaceError,
    staleTime: ({ value: { hold } }) => (hold === null ? '30 seconds' : '5 seconds'),
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.SearchPullRequests(request)),
    ),
  )
}

export const pullRequestSearchDebounce: Duration.Input = '180 millis'

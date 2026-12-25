import { SearchFiles as SearchFilesRequest } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { Duration } from 'effect'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class SearchFiles extends Query.Service<SearchFiles>()('workspace/SearchFiles', {
  args: SearchFilesRequest.fields,
  success: Schema.Array(Schema.NonEmptyString),
  error: WorkspaceError,
  staleTime: '10 seconds',
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.SearchFiles))
}

export const fileSearchDebounce: Duration.Input = '120 millis'

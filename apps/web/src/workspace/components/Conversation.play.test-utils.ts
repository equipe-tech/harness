import { Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestHost } from 'effect/ui/testing'

import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'

export const conversationPlatform = Layer.mergeAll(
  TimelinePositions.layer,
  TestHost.layer(),
  WorkspaceClient.layer.pipe(Layer.provideMerge(FetchHttpClient.layer)),
)

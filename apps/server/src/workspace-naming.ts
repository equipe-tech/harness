import { liveProviders } from '@harness/thread-runtime/provider-runtime'

import { makeWorkspaceNaming } from './workspace-name-generation.ts'

export const suggestWorkspaceName = makeWorkspaceNaming(liveProviders)

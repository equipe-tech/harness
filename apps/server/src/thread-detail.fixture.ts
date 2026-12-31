import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { emptyRevision } from './workspace-thread-revision.ts'
import type { ThreadRevision } from './workspace-thread-revision.ts'

export const runId = RunId.make('run')

export const accepted = {
  _tag: 'InputAccepted',
  inputId: InputId.make('input'),
  runId,
  sequence: 1,
  recordedAt: null,
} as const satisfies ThreadEvent

export const threadDetail: ThreadDetail = {
  id: ThreadId.make('thread'),
  project: '/work',
  projectName: 'work',
  title: 'Thread',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  runStartedAt: null,
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  sequence: 0,
  timeline: [],
}

export const threadRevision: ThreadRevision = {
  ...emptyRevision,
  model: threadDetail.model,
  thinking: threadDetail.thinking,
  speed: threadDetail.speed,
  live: true,
}

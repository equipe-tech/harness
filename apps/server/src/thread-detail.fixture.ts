import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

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

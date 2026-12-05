import { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { WorkspaceReader } from './workspace.ts'

const thread = (
  id: string,
  project: string,
  title: string,
  provider: ThreadSummary['provider'],
  status: ThreadSummary['status'],
  age?: string,
): ThreadSummary => {
  const summary = { id: ThreadId.make(id), project, projectName: project, title, provider, status }

  return age === undefined ? summary : { ...summary, age }
}

const dossier = thread(
  'dossier-progress',
  'serra-corretora',
  'Fix dossier progress on reopen',
  'Codex',
  'Running',
)

const threads = [
  dossier,
  thread('plan-selection', 'serra-corretora', 'Plan selection by city', 'Claude', 'Waiting'),
  thread('emission-copy', 'serra-corretora', 'Audit emission copy', 'Claude', 'Done', '2h'),
  thread('court-numbers', 'vetor-jurimetria', 'Map CNJ numbers to courts', 'Claude', 'Waiting'),
  thread('court-index', 'vetor-jurimetria', 'Index court decisions', 'Codex', 'Running'),
  thread('party-names', 'vetor-jurimetria', 'Normalize party names', 'Claude', 'Done', '1d'),
  thread('tenant-limit', 'atlas-api', 'Rate limit per tenant', 'Codex', 'Done', '3d'),
]

type Entry = ThreadDetail['timeline'][number]

const message = (sequence: number, role: 'User' | 'Assistant', text: string): Entry => ({
  _tag: 'Message',
  sequence: ThreadSequence.make(sequence),
  role,
  text,
})

const tool = (
  sequence: number,
  name: string,
  detail: string,
  result: string,
  succeeded = false,
): Entry => ({
  _tag: 'Tool',
  sequence: ThreadSequence.make(sequence),
  name,
  detail,
  result,
  succeeded,
})

const timeline = [
  message(
    39,
    'User',
    'When a dossier is reopened the progress resets to zero. Keep the saved progress and add a regression test.',
  ),
  message(
    40,
    'Assistant',
    "The reset comes from the reopen path rebuilding the state from the draft. I'll read the progress feature first, then run its tests.",
  ),
  tool(41, 'search', 'progress apps/web/src/features/dossier', '6 matches'),
  tool(42, 'read', 'features/dossier/dossier-progress.tsx', '212 lines'),
  tool(43, 'apply_patch', 'features/dossier/dossier-progress.tsx', '+14 -3'),
  tool(44, 'exec_command', 'bun test ./dossier-progress.test.ts', '3 passed', true),
  message(
    45,
    'Assistant',
    'Reopen now reads the saved progress instead of the draft. The new test fails on the old code and passes now.',
  ),
]

const detail = (summary: ThreadSummary): ThreadDetail => {
  const threadDetail = {
    ...summary,
    model: summary.provider === 'Codex' ? 'gpt-5.5' : 'claude-opus-4.8',
    thinking: 'high',
    host: 'nothing',
    timeline: [],
  }

  return summary.id === dossier.id
    ? {
        ...threadDetail,
        timeline,
        branch: 'fix/dossier-progress',
        draft: 'Also cover the case where the draft is newer than the saved progress',
        meters: { context: 38, cache: 82, quota: 61 },
      }
    : threadDetail
}

export const previewWorkspace = Layer.succeed(WorkspaceReader, {
  revision: () => Effect.succeed({ sequence: 0, model: null, thinking: null }),
  GetWorkspace: () => Effect.succeed({ threads, preview: true }),
  GetThread: ({ id }) => {
    const summary = threads.find((entry) => entry.id === id)

    return summary
      ? Effect.succeed(detail(summary))
      : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
  },
})

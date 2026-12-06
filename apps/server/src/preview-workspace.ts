import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectFolder, ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { ProjectFolders, projectChoice } from './project-folders.ts'
import { WorkspaceReader } from './workspace.ts'

const thread = (
  id: string,
  project: string,
  title: string,
  provider: ThreadSummary['provider'],
  status: ThreadSummary['status'],
  lastActivityAt: number | null = null,
): ThreadSummary => ({
  id: ThreadId.make(id),
  project,
  projectName: project,
  title,
  provider,
  status,
  lastActivityAt,
})

const previewTime = Date.now()
const hour = 60 * 60 * 1000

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
  thread(
    'emission-copy',
    'serra-corretora',
    'Audit emission copy',
    'Claude',
    'Idle',
    previewTime - 2 * hour,
  ),
  thread('court-numbers', 'vetor-jurimetria', 'Map CNJ numbers to courts', 'Claude', 'Waiting'),
  thread('court-index', 'vetor-jurimetria', 'Index court decisions', 'Codex', 'Running'),
  thread(
    'party-names',
    'vetor-jurimetria',
    'Normalize party names',
    'Claude',
    'Idle',
    previewTime - 24 * hour,
  ),
  thread(
    'tenant-limit',
    'atlas-api',
    'Rate limit per tenant',
    'Codex',
    'Idle',
    previewTime - 72 * hour,
  ),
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
  startedAt: null,
  finishedAt: null,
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

const previewQuota = {
  usedPercent: 61,
  window: 10_080,
  resetsAt: 1_893_456_000_000,
  observedAt: 1_892_851_200_000,
}

const detail = (summary: ThreadSummary): ThreadDetail => {
  const threadDetail: ThreadDetail = {
    ...summary,
    model: summary.provider === 'Codex' ? 'gpt-5.5' : 'claude-opus-4.8',
    thinking: 'high',
    speed: 'standard',
    host: 'nothing',
    timeline: [],
    sequence: 0,
    runStartedAt: null,
  }

  if (summary.status === 'Waiting') {
    const runId = RunId.make(summary.id)

    const question =
      summary.id === 'plan-selection'
        ? 'Which city should I use?'
        : 'Which court should I start with?'

    return {
      ...threadDetail,
      runId,
      pendingQuestion: { runId, toolCallId: ToolCallId.make('ask'), question, options: [] },
    }
  }

  return summary.id === dossier.id
    ? {
        ...threadDetail,
        timeline,
        sequence: timeline.at(-1)?.sequence ?? 0,
        branch: 'fix/dossier-progress',
        draft: 'Also cover the case where the draft is newer than the saved progress',
        meters: { context: 38, quota: previewQuota },
      }
    : threadDetail
}

const readThread = (id: ThreadId) => {
  const summary = threads.find((entry) => entry.id === id)

  return summary
    ? Effect.succeed({ detail: detail(summary), events: [] })
    : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
}

export const previewWorkspace = Layer.succeed(WorkspaceReader, {
  GetQuotas: () => Effect.succeed({ Codex: previewQuota }),
  revision: () =>
    Effect.succeed({
      sequence: 0,
      readSequence: 0,
      model: null,
      thinking: null,
      speed: null,
      live: false,
      quota: undefined,
    }),
  MarkThreadRead: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  readWorkspace: () => Effect.succeed({ threads, preview: true }),
  readThread,
  GetThread: ({ id }) => Effect.map(readThread(id), ({ detail }) => detail),
})

const previewProjects = ['serra-corretora', 'vetor-jurimetria', 'atlas-api'].map(projectChoice)

const previewFolders: ReadonlyArray<ProjectFolder> = [
  { name: 'billing-svc', path: '~/repos/billing-svc', git: true, branch: 'main', added: false },
  { name: 'landing-2027', path: '~/repos/landing-2027', git: true, branch: 'next', added: false },
  {
    name: 'serra-corretora',
    path: '~/repos/serra-corretora',
    git: true,
    branch: 'next',
    added: true,
  },
  { name: 'scratch', path: '~/repos/scratch', git: false, branch: null, added: false },
]

const previewBranches = [
  'next',
  'audit',
  'feat/sulamerica-master-credential',
  'fix/address-review-followups',
  'fix/admins-are-not-brokers',
  'fix/catalog-replay-followups',
]

const previewWorktrees = [
  {
    path: '~/.harness/worktrees/serra-corretora/fix-dossier-progress',
    name: 'fix/dossier-progress',
  },
  { path: '~/.harness/worktrees/serra-corretora/plan-selection', name: 'plan-selection-by-city' },
  { path: '~/.harness/worktrees/serra-corretora/audit-emission', name: 'audit-emission-copy' },
].map((worktree) => ({ ...worktree, branch: worktree.name }))

export const previewProjectFolders = Layer.succeed(ProjectFolders, {
  newChat: Effect.succeed({
    host: 'nothing',
    projects: previewProjects,
    models: [
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        provider: 'Codex' as const,
        thinkingLevels: ['low', 'medium', 'high'],
        speeds: ['standard'],
      },
    ],
    model: 'gpt-5.5',
    thinking: 'high',
    speed: 'standard',
  }),
  browse: (path) => {
    const prefix = path.slice(path.lastIndexOf('/') + 1).toLowerCase()

    return Effect.succeed(
      previewFolders.filter(({ name }) => name.toLowerCase().startsWith(prefix)),
    )
  },
  add: (path) => Effect.succeed(projectChoice(path.replace(/\/+$/u, ''))),
  checkout: (project) =>
    Effect.succeed({
      project,
      current: 'next',
      branches: previewBranches,
      worktrees: project === 'serra-corretora' ? previewWorktrees : [],
    }),
})

import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { GitHubStatus } from '@harness/contracts/github-connection'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectFolder, ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { GitHubCliUpdates } from './github-cli-updates.ts'
import { GitHubConnection } from './github-connection.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { MentionSources } from './mention-sources.ts'
import { previewBackground } from './preview-background.ts'
import { previewCases } from './preview-cases.ts'
import { previewDelegation } from './preview-delegation.ts'
import { previewDossier, previewDossierHistory, previewDossierWorker } from './preview-dossier.ts'
import { previewImageBytes } from './preview-images.ts'
import { pullRequestCases } from './preview-pull-request-cases.ts'
import { withPreviewUsage } from './preview-recorder.ts'
import { previewSideChats } from './preview-side-chats.ts'
import { ProjectFolders, projectChoice } from './project-folders.ts'
import { projectWorkers } from './thread-workers.ts'
import { projectWork } from './timeline.ts'
import { emptyRevision } from './workspace-thread-revision.ts'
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
  alert: null,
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

const commands = previewBackground(previewTime)

const cases = [
  ...commands.cases,
  ...previewCases(previewTime),
  ...previewDelegation(previewTime),
  ...previewSideChats(previewTime),
  previewDossierWorker(previewTime),
  ...previewDossierHistory(previewTime),
]

const pullRequestHistories = new Map(
  pullRequestCases(previewTime).map(({ id, events }) => [id, events] as const),
)

const dossierEvents = withPreviewUsage(previewDossier(previewTime))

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
  {
    ...thread(
      'invoice-backfill',
      'serra-corretora',
      'Backfill stored invoices',
      'Codex',
      'Done',
      previewTime - 50 * hour,
    ),
    archivedAt: previewTime - 48 * hour,
  },
  {
    ...thread(
      'court-aliases',
      'vetor-jurimetria',
      'Merge court aliases',
      'Claude',
      'Idle',
      previewTime - 122 * hour,
    ),
    archivedAt: previewTime - 120 * hour,
  },
  ...pullRequestCases(previewTime).map(({ id, title }) =>
    thread(id, 'pull-request-cases', title, 'Claude', 'Idle', previewTime - 3 * hour),
  ),
  ...cases.map((entry) => {
    const { id, title, status, events, coordinator, sideChat } = entry
    const { project = 'transcript-cases' } = entry
    const { runStartedAt } = projectThreadStatus(events, 0, true)
    const waitingFor = entry.detail?.waitingFor

    return {
      ...thread(id, project, title, 'Codex', status, events.at(-1)?.recordedAt ?? null),
      ...(coordinator !== undefined && { coordinator: ThreadId.make(coordinator) }),
      ...(sideChat && { sideChat }),
      ...(runStartedAt !== null && { runStartedAt }),
      ...(waitingFor && { waitingFor }),
    }
  }),
]

const previewAccounts = [
  { provider: 'Claude' as const, id: 'preview-studio', label: 'studio@equipe.tech' },
  { provider: 'Codex' as const, id: 'preview-work', label: 'nothing@serra.com.br' },
  { provider: 'Codex' as const, id: 'preview-personal', label: 'nothing@gmail.com' },
]

const previewWindow = (window: number | string, usedPercent: number, resetsIn: number) => ({
  usedPercent,
  window,
  resetsAt: previewTime + resetsIn,
  observedAt: previewTime,
})

const previewUsage = new Map([
  [
    'preview-studio',
    [previewWindow('five_hour', 100, 2 * hour), previewWindow('seven_day', 91, 60 * hour)],
  ],
  ['preview-work', [previewWindow(300, 42, 3 * hour), previewWindow(10_080, 61, 90 * hour)]],
  ['preview-personal', [previewWindow(300, 8, 4 * hour), previewWindow(10_080, 23, 130 * hour)]],
])

const previewQuota = {
  usedPercent: 61,
  window: 10_080,
  resetsAt: 1_893_456_000_000,
  observedAt: 1_892_851_200_000,
}

const dossierBranch = 'fix/dossier-progress'

const detail = (summary: ThreadSummary): ThreadDetail => {
  const threadDetail: ThreadDetail = {
    ...summary,
    model: summary.provider === 'Codex' ? 'gpt-6.2-sol' : 'claude-opus-5-6',
    thinking: 'high',
    speed: 'standard',
    host: 'nothing',
    timeline: [],
    sequence: 0,
    runStartedAt: summary.runStartedAt ?? null,
  }

  const found = cases.find(({ id }) => id === summary.id)

  if (found) {
    return {
      ...threadDetail,
      ...projectWork(found.events),
      ...projectWorkers(found.events),
      sequence: found.events.length,
      ...found.detail,
      ...(found.detail?.meters && { meters: { ...found.detail.meters, quota: previewQuota } }),
    }
  }

  const history = pullRequestHistories.get(summary.id)

  if (history) {
    return {
      ...threadDetail,
      ...projectWork(history),
      ...projectWorkers(history),
      sequence: history.length,
    }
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
      pendingQuestion: {
        runId,
        toolCallId: ToolCallId.make('ask'),
        questions: [legacyQuestion(question, [])],
      },
    }
  }

  return summary.id === dossier.id
    ? {
        ...threadDetail,
        ...projectWork(dossierEvents),
        ...projectWorkers(dossierEvents),
        sequence: dossierEvents.length,
        runStartedAt: previewTime - 2 * 60 * 1000,
        branch: dossierBranch,
        meters: {
          context: 38,
          contextSize: { tokens: 76_000, window: 200_000 },
          quota: previewQuota,
        },
      }
    : threadDetail
}

const readThread = (id: ThreadId) => {
  const summary = threads.find((entry) => entry.id === id)

  return summary
    ? Effect.succeed({ detail: detail(summary), events: previewEvents(id), live: false })
    : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
}

const previewEvents = (id: ThreadId) =>
  id === dossier.id ? dossierEvents : (cases.find((entry) => entry.id === id)?.events ?? [])

const previewAccountUsage = () =>
  Effect.succeed({
    accounts: previewAccounts.map((account) => ({
      ...account,
      windows: previewUsage.get(account.id) ?? [],
    })),
  })

export const previewWorkspace = Layer.succeed(WorkspaceReader, {
  background: commands.background,
  GetQuotas: previewAccountUsage,
  revision: (id) =>
    Effect.succeed({ ...emptyRevision, branch: id === dossier.id ? dossierBranch : null }),
  MarkThreadRead: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  GetUsage: previewAccountUsage,
  readWorkspace: () => Effect.succeed({ threads, preview: true }),
  readThread,
  readHistory: (id) => Effect.map(readThread(id), ({ events }) => events),
  GetThread: ({ id }) => Effect.map(readThread(id), ({ detail }) => detail),
  GetThreadSession: ({ id }) => Effect.map(readThread(id), ({ detail }) => detail),
  GetThreadAlertPreviews: () => Effect.succeed([]),
  GetThreadAttachment: ({ id, attachmentId }) => {
    const attachment = previewEvents(id)
      .flatMap((event) => (event._tag === 'InputQueued' ? event.attachments : []))
      .find((entry) => entry.id === attachmentId)

    return attachment === undefined
      ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
      : Effect.succeed({ attachment, bytes: previewImageBytes })
  },
})

const previewProjects = ['serra-corretora', 'vetor-jurimetria', 'atlas-api'].map((path) =>
  projectChoice(path),
)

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

const previewOptions = {
  models: [
    {
      id: 'claude-opus-5-6',
      name: 'Claude Opus 5.6',
      provider: 'Claude' as const,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      speeds: ['standard'],
      imageInput: true,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-sonnet-5-6',
      name: 'Claude Sonnet 5.6',
      provider: 'Claude' as const,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      speeds: ['standard'],
      imageInput: true,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-haiku-5-5',
      name: 'Claude Haiku 5.5',
      provider: 'Claude' as const,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      speeds: ['standard'],
      imageInput: true,
      contextWindow: 200_000,
    },
    {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      provider: 'Codex' as const,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      speeds: ['standard', 'fast', 'ultrafast'],
      imageInput: true,
      contextWindow: 500_000,
    },
    {
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      provider: 'Codex' as const,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      speeds: ['standard', 'fast'],
      imageInput: true,
      contextWindow: 272_000,
    },
  ],
  model: 'gpt-6.2-sol',
  thinking: 'high',
  speed: 'standard',
}

export const previewProjectFolders = Layer.succeed(ProjectFolders, {
  threadOptions: (includeAccounts) =>
    Effect.succeed({ ...previewOptions, accounts: includeAccounts ? previewAccounts : [] }),
  ensureListed: (path) =>
    previewProjects.some((project) => project.path === path)
      ? Effect.void
      : Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
  newChat: Effect.succeed({
    ...previewOptions,
    host: 'nothing',
    projects: previewProjects,
    accounts: previewAccounts,
  }),
  browse: (path) => {
    const prefix = path.slice(path.lastIndexOf('/') + 1).toLowerCase()

    return Effect.succeed(
      previewFolders.filter(({ name }) => name.toLowerCase().startsWith(prefix)),
    )
  },
  add: (path) => Effect.succeed(projectChoice(path.replace(/\/+$/u, ''))),
  list: Effect.succeed(
    previewProjects.map((project) => ({ ...project, shown: `~/Workspaces/${project.name}` })),
  ),
  rename: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  remove: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  restoreThreadProject: () => Effect.void,
  defaults: Effect.succeed({ host: 'nothing', folder: '~/Workspaces' }),
  setDefaultFolder: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  inspect: (path) =>
    Effect.succeed({
      shown: path,
      exists: previewFolders.some(({ name }) => path.replace(/\/+$/u, '').endsWith(`/${name}`)),
    }),
  checkout: (project) =>
    Effect.succeed({
      project,
      current: 'next',
      branches: previewBranches,
      worktrees: project === 'serra-corretora' ? previewWorktrees : [],
    }),
})

export const previewGitHub = (now: number) =>
  GitHubConnection.readOnly(
    GitHubStatus.cases.SignedIn.make({
      login: 'octocat',
      ready: true,
      missingScopes: ['workflow'],
    }),
    {
      graphql: { limit: 5000, remaining: 3120, resetsAt: now + 25 * 60_000 },
      rest: { limit: 5000, remaining: 4990, resetsAt: now + 40 * 60_000 },
    },
  )

export const previewGitHubCli = GitHubCliUpdates.readOnly({
  state: 'Available',
  version: '2.107.0',
  minimum: '2.81.0',
  latest: '2.108.0',
  homebrew: true,
})

const previewRepository = (
  owner: string,
  name: string,
  language: string | null,
  hours: number,
  options: { readonly private?: boolean; readonly added?: boolean } = {},
) => ({
  owner,
  name,
  private: options.private ?? false,
  language,
  pushedAt: previewTime - hours * hour,
  project:
    options.added === true
      ? { name, path: `/Users/octocat/Workspaces/${name}`, shown: `~/Workspaces/${name}` }
      : null,
})

export const previewGitHubRepositories = GitHubRepositories.readOnly(
  {
    listedAt: previewTime,
    repositories: [
      previewRepository('octocat', 'profittex', 'TypeScript', 2, { private: true }),
      previewRepository('equipe-tech', 'harness', 'TypeScript', 5, { private: true }),
      previewRepository('equipe-tech', 'serra-corretora', 'TypeScript', 24, {
        private: true,
        added: true,
      }),
      previewRepository('equipe-tech', 'vetor-jurimetria', 'Python', 72, { private: true }),
      previewRepository('octocat', 'dotfiles', 'Shell', 960),
    ],
  },
  ['equipe-tech'],
)

const previewFiles = [
  'apps/web/src/dossier/quote-draft.ts',
  'apps/web/src/dossier/progress.ts',
  'apps/web/src/dossier/progress.test.ts',
  'packages/db/migrations/quotes.sql',
  'packages/db/migrations/dossiers.sql',
]

const previewSkills = [
  {
    name: 'testing',
    description: 'Choose test layers and write regression proof',
    source: 'Project' as const,
  },
  { name: 'fix-ci', description: 'Diagnose and fix failed checks', source: 'Project' as const },
  { name: 'unslop', description: 'Cut AI tells from any writing', source: 'Personal' as const },
]

export const previewMentionSources = Layer.succeed(MentionSources, {
  searchFiles: ({ query }) =>
    Effect.succeed(previewFiles.filter((path) => path.includes(query.toLowerCase()))),
  listSkills: () => Effect.succeed(previewSkills),
})

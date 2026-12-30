import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectFolder } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { ProjectFolders, projectChoice } from './project-folders.ts'

export const previewAccounts = [
  { provider: 'Claude' as const, id: 'preview-studio', label: 'studio@equipe.tech' },
  { provider: 'Codex' as const, id: 'preview-work', label: 'nothing@serra.com.br' },
  { provider: 'Codex' as const, id: 'preview-personal', label: 'nothing@gmail.com' },
]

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

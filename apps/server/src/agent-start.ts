import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { selectionRefusal } from '@harness/agent-loop/task-delegation'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { resolveModelSettings } from '@harness/thread-runtime/thread-settings'
import { Effect, Layer, Option } from 'effect'

import { branchCandidates } from './branch-candidates.ts'
import { defaultRemote, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import type { GitRefs, GitRemotes } from './checkout-refs.ts'
import { provisionalBranch } from './git-checkout.ts'
import { remoteBranch } from './remote-base.ts'
import type { NewWorktree } from './remote-base.ts'

export const refusedStart = (message: string) =>
  new ToolFailure({ message: `${message} No thread was started.` })

const unknownBase = (base: string, refs: GitRefs, remotes: GitRemotes) => {
  const remote = defaultRemote(remotes)
  const main = refs.defaults.get(remote)
  const tracked = [base, ...(main === undefined ? [] : [main])].map((name) => `${remote}/${name}`)

  const example = tracked.find((name) => refs.tracking.has(name))

  return refusedStart(
    [
      `No local or remote-tracking branch is named ${JSON.stringify(base)}.`,
      `Set base to an existing branch${example === undefined ? '' : ` such as ${example}`}.`,
      'If the branch is new on a remote, run git fetch first.',
    ].join(' '),
  )
}

const checkWorktree = Effect.fnUntraced(function* (
  { project, inputId }: CreateThread,
  checkout: NewWorktree,
) {
  const { base, name } = checkout

  const [refs, remotes] = yield* Effect.all([readGitRefs(project), readGitRemotes(project)]).pipe(
    Effect.mapError(() =>
      refusedStart(
        'Could not read the Git branches of this project. A new worktree needs a Git repository.',
      ),
    ),
  )

  const local = refs.branches.has(base)
  const source = !local && refs.tracking.has(base) ? remoteBranch(base, remotes) : undefined

  if (!local && source === undefined) {
    return yield* unknownBase(base, refs, remotes)
  }

  yield* branchCandidates({
    ...(name !== undefined && { name }),
    automaticName: provisionalBranch(inputId),
    branches: Array.from(refs.branches.keys()),
  }).pipe(
    Effect.mapError(() =>
      refusedStart(
        name === undefined
          ? 'Existing branches block every automatic branch name. Pass branch with a name such as fix/login-form.'
          : `Branch ${JSON.stringify(name)} conflicts with an existing branch. Pass another name or omit branch.`,
      ),
    ),
  )

  return source === undefined ? checkout : { ...checkout, fromRemote: true, source }
})

const checkAgentStart = Effect.fnUntraced(function* (
  request: CreateThread,
  catalog: ThreadCatalog['Service'],
  source?: ThreadId,
) {
  yield* resolveModelSettings(request).pipe(
    Effect.mapError((failure) => refusedStart(selectionRefusal(failure, request.model))),
  )

  const { checkout } = request

  const node =
    source &&
    Option.getOrUndefined(
      yield* catalog.starts
        .remote(source)
        .pipe(Effect.mapError(() => refusedStart('Could not verify the source thread.'))),
    )

  if (node) {
    if (checkout._tag !== 'NewWorktree' || !['origin/next', 'next'].includes(checkout.base)) {
      return yield* refusedStart('This project requires checkout new with base origin/next.')
    }

    const { owner, name } = node

    return {
      ...request,
      remoteProject: { owner, name },
      checkout: {
        ...checkout,
        base: 'next',
        fromRemote: true,
        source: { remote: 'origin', branch: 'next' },
      },
    }
  }

  return checkout._tag === 'NewWorktree'
    ? { ...request, checkout: yield* checkWorktree(request, checkout) }
    : request
})

export const agentStartCheck =
  <E>(
    providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
    catalog: ThreadCatalog['Service'],
  ) =>
  (request: CreateThread, source?: ThreadId) =>
    Layer.build(providers(request.project)).pipe(
      Effect.mapError(() => refusedStart('The models of this project are not available.')),
      Effect.flatMap((models) =>
        checkAgentStart(request, catalog, source).pipe(Effect.provideContext(models)),
      ),
      Effect.scoped,
    )

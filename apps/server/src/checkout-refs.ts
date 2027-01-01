import type { GitHubRemote } from '@harness/contracts/github-links'
import { GitHubSegment } from '@harness/contracts/github-repositories'
import { Effect, Redacted, Schema } from 'effect'

import { git } from './git-checkout.ts'
import { readGit, readGitOutput } from './git-read.ts'
import { gitHubRemote } from './github-cli.ts'

export type GitRemotes = ReadonlyMap<string, GitHubRemote | null>

type Upstream = {
  readonly remote: string
  readonly branch: string
  readonly pushedTo: boolean
}

type LocalBranch = {
  readonly head: string
  readonly upstream: Upstream | undefined
  readonly pushRemote: string | undefined
}

export type GitRefs = {
  readonly branches: ReadonlyMap<string, LocalBranch>
  readonly tracking: ReadonlyMap<string, string>
  readonly defaults: ReadonlyMap<string, string>
}

export type BranchHead = {
  readonly headBranch: string
  readonly head: string | null
  readonly repository: GitHubRemote | null
  readonly remote: string | null
  readonly remoteRef: string | null
  readonly remoteHead: string | null
  readonly published: boolean
  readonly onDefault: boolean
}

const isSegment = Schema.is(GitHubSegment)

export const gitHubRepository = (url: string) => {
  const found = gitHubRemote(url)

  return found !== undefined && isSegment(found.owner) && isSegment(found.name) ? found : null
}

export const repositoryKey = ({ owner, name }: GitHubRemote) => `${owner}/${name}`.toLowerCase()

const checkoutOrigin = (path: string, urls: 'First' | 'Only') =>
  Effect.gen(function* () {
    const root = yield* git(path, ['rev-parse', '--show-toplevel'])

    if (root !== path) {
      return undefined
    }

    const url = yield* git(path, [
      'remote',
      'get-url',
      ...(urls === 'Only' ? ['--all'] : []),
      'origin',
    ])

    const remote = gitHubRepository(url)

    return remote === null
      ? undefined
      : { remote, key: repositoryKey(remote), url: Redacted.make(url) }
  }).pipe(Effect.orElseSucceed(() => undefined))

export const gitHubCheckout = (path: string) => checkoutOrigin(path, 'Only')

export const localGitHubOrigin = (path: string) =>
  Effect.map(checkoutOrigin(path, 'First'), (origin) => origin?.key)

export const hasWorktreeConfig = (cwd: string) =>
  readGit(cwd, ['config', '--type=bool', '--get', 'extensions.worktreeConfig']).pipe(
    Effect.map(({ stdout }) => stdout.trim() === 'true'),
  )

export const readGitRemotes = (cwd: string) =>
  readGitOutput(cwd, ['remote', '-v']).pipe(
    Effect.map((output): GitRemotes => {
      const remotes = new Map<string, GitHubRemote | null>()

      for (const line of output.split('\n')) {
        const [name, rest] = line.split('\t')

        if (name === undefined || rest === undefined) {
          continue
        }

        const push = rest.endsWith(' (push)')
        const url = rest.slice(0, rest.lastIndexOf(' '))

        if (push || !remotes.has(name)) {
          remotes.set(name, gitHubRepository(url))
        }
      }

      return remotes
    }),
  )

const refFormat = [
  '%(refname)',
  '%(objectname)',
  '%(upstream:remotename)',
  '%(upstream:remoteref)',
  '%(push:remotename)',
  '%(symref)',
  '%(upstream)',
  '%(push)',
].join('%00')

const localPrefix = 'refs/heads/'
const trackingPrefix = 'refs/remotes/'

const namedRemote = (name: string) => (name === '' || name === '.' ? undefined : name)

const localBranch = (fields: ReadonlyArray<string>): LocalBranch => {
  const [, head = '', remoteName = '', remoteRef = '', pushName = '', , tracked = '', pushed = ''] =
    fields

  const remote = namedRemote(remoteName)

  return {
    head,
    upstream:
      remote !== undefined && remoteRef.startsWith(localPrefix)
        ? {
            remote,
            branch: remoteRef.slice(localPrefix.length),
            pushedTo: tracked !== '' && tracked === pushed,
          }
        : undefined,
    pushRemote: namedRemote(pushName),
  }
}

const addRemoteDefault = (defaults: Map<string, string>, ref: string, symref: string) => {
  const remote = ref.slice(trackingPrefix.length, -'/HEAD'.length)
  const prefix = `${trackingPrefix}${remote}/`

  if (symref.startsWith(prefix)) {
    defaults.set(remote, symref.slice(prefix.length))
  }
}

const parseRefs = (output: string): GitRefs => {
  const branches = new Map<string, LocalBranch>()
  const tracking = new Map<string, string>()
  const defaults = new Map<string, string>()

  for (const line of output.split('\n')) {
    const fields = line.split('\0')
    const [ref = '', head = ''] = fields
    const symref = fields[5] ?? ''

    if (ref.startsWith(localPrefix)) {
      branches.set(ref.slice(localPrefix.length), localBranch(fields))
    } else if (ref.startsWith(trackingPrefix) && symref === '') {
      tracking.set(ref.slice(trackingPrefix.length), head)
    } else if (ref.startsWith(trackingPrefix) && ref.endsWith('/HEAD')) {
      addRemoteDefault(defaults, ref, symref)
    }
  }

  return { branches, tracking, defaults }
}

const pushesToUrl = ({ upstream, pushRemote }: LocalBranch) =>
  upstream === undefined && pushRemote !== undefined && gitHubRepository(pushRemote) !== null

const branchSetting = /^branch\.(.*)\.(remote|merge)\n(.*)$/u

const urlUpstreams = (cwd: string, refs: GitRefs) =>
  readGit(cwd, ['config', '-z', '--get-regexp', String.raw`^branch\..*\.(remote|merge)$`]).pipe(
    Effect.map(({ stdout }): GitRefs => {
      const settings = new Map<string, string>()

      for (const record of stdout.split('\0')) {
        const [, branch, key, value] = branchSetting.exec(record) ?? []

        if (value !== undefined) {
          settings.set(`${key}:${branch}`, value)
        }
      }

      const branches = new Map(refs.branches)

      for (const [name, local] of refs.branches) {
        const remote = settings.get(`remote:${name}`)
        const merge = settings.get(`merge:${name}`)

        if (pushesToUrl(local) && remote !== undefined && merge?.startsWith(localPrefix)) {
          const branch = merge.slice(localPrefix.length)

          branches.set(name, { ...local, upstream: { remote, branch, pushedTo: false } })
        }
      }

      return { ...refs, branches }
    }),
  )

export const readGitRefs = (cwd: string) =>
  readGitOutput(cwd, ['for-each-ref', `--format=${refFormat}`, 'refs/heads', 'refs/remotes']).pipe(
    Effect.map(parseRefs),
    Effect.flatMap((refs) =>
      [...refs.branches.values()].some(pushesToUrl)
        ? urlUpstreams(cwd, refs)
        : Effect.succeed(refs),
    ),
  )

const firstOf = <A>(
  names: ReadonlyArray<string | undefined>,
  find: (name: string) => A | null | undefined,
) => {
  for (const name of names) {
    const found = name === undefined ? undefined : find(name)

    if (found !== undefined && found !== null) {
      return found
    }
  }

  return null
}

const trackedRef = (name: string, refs: GitRefs) => {
  const remoteHead = refs.tracking.get(name) ?? null

  return {
    remoteRef: remoteHead === null ? null : `${trackingPrefix}${name}`,
    remoteHead,
  }
}

export const defaultRemote = (remotes: GitRemotes) => {
  const [only, ...others] = remotes.keys()

  return only !== undefined && others.length === 0 ? only : 'origin'
}

const preferredRemotes = (local: LocalBranch | undefined, remotes: GitRemotes) => [
  local?.pushRemote,
  local?.upstream?.remote,
  defaultRemote(remotes),
]

const isUrlRemote = (upstream: Upstream | undefined, remotes: GitRemotes) =>
  upstream !== undefined &&
  !remotes.has(upstream.remote) &&
  gitHubRepository(upstream.remote) !== null

const publication = (
  headBranch: string,
  upstream: Upstream | undefined,
  pushName: string | undefined,
  refs: GitRefs,
  remotes: GitRemotes,
) => {
  const tracked = trackedRef(`${pushName}/${headBranch}`, refs)
  const pushedToUrl = upstream?.remote === pushName && isUrlRemote(upstream, remotes)

  return { ...tracked, published: tracked.remoteRef !== null || pushedToUrl }
}

const headName = (
  branch: string,
  upstream: Upstream | undefined,
  remotes: GitRemotes,
  defaults: ReadonlySet<string | undefined>,
) => {
  if (upstream === undefined || defaults.has(upstream.branch)) {
    return branch
  }

  return upstream.pushedTo || isUrlRemote(upstream, remotes) ? upstream.branch : branch
}

const defaultNames = (
  preferred: ReadonlyArray<string | undefined>,
  refs: GitRefs,
  repository: GitHubRemote | null,
  observedDefault: (repository: GitHubRemote) => string | undefined,
) =>
  new Set([
    repository === null ? undefined : observedDefault(repository),
    ...preferred.map((name) => (name === undefined ? undefined : refs.defaults.get(name))),
  ])

export const branchHead = (
  branch: string,
  refs: GitRefs,
  remotes: GitRemotes,
  observedDefault: (repository: GitHubRemote) => string | undefined,
): BranchHead => {
  const local = refs.branches.get(branch)
  const preferred = preferredRemotes(local, remotes)
  const pushName = preferred.find((name) => name !== undefined)
  const remote = firstOf(preferred, (name) => (remotes.has(name) ? name : null))

  const repository = firstOf(preferred, (name) =>
    remotes.has(name) ? remotes.get(name) : gitHubRepository(name),
  )

  const defaults = defaultNames(preferred, refs, repository, observedDefault)
  const headBranch = headName(branch, local?.upstream, remotes, defaults)

  return {
    headBranch,
    head: local?.head ?? null,
    repository,
    remote,
    ...publication(headBranch, local?.upstream, pushName, refs, remotes),
    onDefault: defaults.has(headBranch),
  }
}

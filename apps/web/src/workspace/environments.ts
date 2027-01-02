import { DesktopCommand } from '@harness/contracts/desktop-nodes'
import type { sideChatRpcs } from '@harness/contracts/side-chat'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Function, Schema } from 'effect'

import type { EnvironmentDirectory } from './environment-directory.ts'
import { attentionQueue, sidebarLists, statusGroups } from './sidebar-order.ts'

export type EnvironmentEntry = EnvironmentDirectory['entries'][number]

type Preparing = NonNullable<EnvironmentDirectory['preparing']>

type Scope = { readonly environments: EnvironmentDirectory | null }

export const localId = 'local'

export const previewThreads = 8
const previewProjects = 6

export const isRemote = ({ environments }: Scope) =>
  environments !== null && environments.active !== localId

export const ownEnvironment = ({ environments }: Scope) =>
  environments?.entries.find(({ id }) => id === environments.active)

export const remoteEnvironment = (scope: Scope) =>
  isRemote(scope) ? ownEnvironment(scope) : undefined

type SideChatCommand = (typeof sideChatRpcs)[number]['_tag']

const relayed = Schema.is(DesktopCommand.fields.tag)

const permits = (scope: Scope, commands: ReadonlyArray<SideChatCommand>) =>
  !isRemote(scope) || commands.every((command) => relayed(command))

export const startsSideChats = (scope: Scope) => permits(scope, ['StartSideChat'])

export const managesSideChats = (scope: Scope) =>
  permits(scope, ['ChangeSideChat', 'DeleteSideChat'])

export const disconnectedEnvironment = (scope: Scope) => {
  const environment = remoteEnvironment(scope)

  return environment && (environment.state !== 'Online' || environment.stale)
    ? environment
    : undefined
}

export const isTrusted = ({
  state,
  reason,
  revoked,
}: Pick<EnvironmentEntry, 'state' | 'reason' | 'revoked'>) =>
  !revoked && state !== 'Revalidate' && reason !== 'NotFound'

export const trustsEnvironment = (scope: Scope) => {
  const own = ownEnvironment(scope)

  return own === undefined || isTrusted(own)
}

export const ownAttention = (scope: Scope, ...queue: Parameters<typeof attentionQueue>) =>
  trustsEnvironment(scope) ? attentionQueue(...queue) : []

export const isDisconnected = (scope: Scope) => disconnectedEnvironment(scope) !== undefined

export const hostedThread = <T extends ThreadDetail>(scope: Scope, thread: T): T => {
  const environment = remoteEnvironment(scope)

  return environment === undefined ? thread : { ...thread, host: environment.name }
}

export const outdatedMark = (outdated: boolean | undefined) => (outdated ? '' : undefined)

export const localEnvironment = ({ environments }: Scope) =>
  environments?.entries.find(({ id }) => id === localId)

export const environmentGlyph = (id: string) => (id === localId ? 'screen' : 'server')

const stateLabels: Record<EnvironmentEntry['state'], string> = {
  Connecting: 'Connecting…',
  Online: 'Online',
  Reconnecting: 'Reconnecting…',
  Offline: 'Offline',
  Unavailable: 'Unavailable',
  Revalidate: 'Needs attention',
}

type Revalidation = { readonly label: string; readonly text: string; readonly renews?: true }

const expired: Revalidation = {
  label: 'Session expired',
  text: 'The saved session no longer works. Confirm the host with its owner, then renew it from your Harness checkout.',
  renews: true,
}

const registration: Revalidation = {
  label: 'Check registration',
  text: 'The saved registration for this node is damaged or has unsafe permissions. Check the permissions of nodes.sqlite on this machine and keep the file.',
}

const revalidations = new Map<string | undefined, Revalidation>([
  ['Pairing', expired],
  ['Unauthorized', expired],
  ['Unsafe', registration],
  ['Corrupt', registration],
  [
    'EnvironmentMismatch',
    {
      label: 'Different server',
      text: 'A different Harness server answered at this address. Stop and confirm the host with its owner.',
    },
  ],
  [
    'HostKey',
    {
      label: 'Host key not trusted',
      text: 'SSH does not trust the key of this host. Confirm the fingerprint with its owner before you change known_hosts.',
    },
  ],
  [
    'Authentication',
    {
      label: 'SSH login refused',
      text: 'The host refused your SSH login. Check your key and your access with the owner.',
    },
  ],
  [
    'Untrusted',
    {
      label: 'Unsafe host',
      text: 'The Harness files on this host have unsafe ownership or permissions. Check them with the owner.',
    },
  ],
])

type State = Pick<EnvironmentEntry, 'id' | 'state'> & { readonly reason?: string | undefined }

export const environmentState = ({ id, state, reason }: State) => {
  if (id === localId && state === 'Online') {
    return undefined
  }

  return (state === 'Revalidate' && revalidations.get(reason)?.label) || stateLabels[state]
}

const unreachable = new Map<string | undefined, string>([
  ['Connection', 'SSH could not reach this node.'],
  ['Timeout', 'This node did not answer in time.'],
  ['Configuration', 'The saved SSH settings for this node do not work.'],
  ['ServerOutdated', 'Harness on this node is too old for this app. Update it on the node.'],
  ['Unavailable', 'Harness is not answering on this node.'],
  ['NotFound', 'This node is no longer registered.'],
])

export const lastUpdate = 'Showing the last update. Runs may still be going.'

type Issue = {
  readonly cause?: string
  readonly command?: string
  readonly retry?: string
}

const revalidation = ({ id, reason }: EnvironmentEntry): Issue => {
  const known = revalidations.get(reason)
  const cause = known?.text ?? 'This node could not be verified. Confirm the host with its owner.'

  return {
    cause,
    ...(known?.renews && { command: `bun apps/desktop/scripts/manage-nodes.ts renew ${id}` }),
    retry: 'Check again',
  }
}

const settles = ({ id, state }: EnvironmentEntry) =>
  id === localId || state === 'Online' || state === 'Connecting' || state === 'Reconnecting'

export const environmentIssue = (entry: EnvironmentEntry): Issue => {
  const { state, reason } = entry

  if (settles(entry)) {
    return {}
  }

  if (state === 'Revalidate') {
    return revalidation(entry)
  }

  const cause = unreachable.get(reason) ?? 'Could not connect to this node.'

  return { cause, retry: 'Reconnect' }
}

const preparationFailures = new Map<string, string>([
  ['InvalidInput', 'Use the owner/name of a GitHub repository.'],
  ['TargetExists', 'The default folder on this node already has a different item with this name.'],
  ['OriginMismatch', 'The folder on this node has a different origin.'],
  ['CloneFailed', 'The clone failed on this node.'],
  ['CloneUnconfirmed', 'The clone may have finished, but this node did not confirm it.'],
  ['InvalidAccount', 'GitHub is not ready on this node. Sign in with the gh CLI there.'],
  ['NotFound', 'The GitHub account on this node cannot see this repository.'],
  ['Unavailable', 'This node did not answer.'],
])

export const preparationText = ({ repository, reason }: Preparing) =>
  reason === undefined
    ? `Preparing ${repository}…`
    : `Could not prepare ${repository}. ${preparationFailures.get(reason) ?? 'Try again.'}`

type PreviewProject = {
  readonly path: string
  readonly name: string
  readonly threads: EnvironmentEntry['threads']
}

export const environmentPreview = Function.memoize((entry: EnvironmentEntry) => {
  const { threads, projects, sends = [] } = entry
  const { live } = sidebarLists({ threads, preview: false }, {})
  const trusted = isTrusted(entry)
  const attention = trusted ? attentionQueue(live) : []

  const recent = live.toSorted(
    (left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0),
  )

  const shown = statusGroups(recent)
    .flatMap((group) => group.threads)
    .slice(0, previewThreads)

  const names = new Map(projects.map(({ path, name }) => [path, name]))

  const listed = Map.groupBy(shown, ({ project }) => project)
    .entries()
    .map(([path, rows]): PreviewProject => ({
      path,
      name: rows[0]?.projectName ?? names.get(path) ?? path,
      threads: rows,
    }))
    .toArray()

  const paths = new Set(listed.map(({ path }) => path))
  const idle = projects.filter(({ path }) => !paths.has(path))
  const room = Math.max(0, previewProjects - listed.length)

  return {
    live,
    attention,
    waiting: Arr.countBy(attention, ({ status }) => status === 'Waiting'),
    sends: trusted ? sends : [],
    projects: [...listed, ...idle.slice(0, room).map((project) => ({ ...project, threads: [] }))],
    hiddenThreads: live.length - shown.length,
    hiddenProjects: Math.max(0, idle.length - room),
  }
})

export const otherAttention = ({ environments }: Scope) => {
  let count = 0
  let waiting = 0

  for (const entry of environments?.entries ?? []) {
    if (entry.id !== environments?.active) {
      const preview = environmentPreview(entry)

      count += preview.attention.length

      waiting += preview.waiting
    }
  }

  return { count, waiting }
}

export const needsUser = (entry: EnvironmentEntry) => {
  const { attention, sends } = environmentPreview(entry)

  return attention.length + sends.length > 0
}

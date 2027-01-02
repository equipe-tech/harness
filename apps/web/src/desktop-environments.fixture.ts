import type {
  DesktopNodeBridge,
  DesktopNodeEvent,
  DesktopNodeRequest,
} from '@harness/contracts/desktop-nodes'
import { EnvironmentId, ThreadId } from '@harness/contracts/ids'
import type { ProjectChoice, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Predicate } from 'effect'

import { desktopNodes } from './workspace/services/DesktopConnection.ts'

const first = EnvironmentId.make('bcf179fe-3e16-428f-9194-fe42f314e454')
const second = EnvironmentId.make('3a8c540b-626c-4d7d-a6e0-fd2927b86185')
const legacy = EnvironmentId.make('4d10e426-6254-4d10-aff5-eeead036cad1')
const audit = ThreadId.make('studio-audit')
const reserved = ThreadId.make('reserved')
const release = { id: 'release', name: 'Release' }
const billing = { path: '/work/billing', name: 'Billing' }
const preparedProject = { path: '/work/checkout-tools', name: 'checkout-tools' }

type Command = Extract<DesktopNodeRequest, { _tag: 'Command' }>

type Connect = Extract<DesktopNodeRequest, { _tag: 'Connect' }>

const reply = (request: Command, value: unknown): DesktopNodeEvent => ({
  ...request,
  _tag: 'Reply',
  body: JSON.stringify([
    { _tag: 'Exit', requestId: request.rpc.id, exit: { _tag: 'Success', value } },
  ]),
})

const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }
const later = 'gpt-6.2-terra'

const host = (id: EnvironmentId) => (id === first ? 'Studio' : 'Build')

const catalog = (id: EnvironmentId, revised: boolean) =>
  revised && id === first
    ? { model: later, offered: [settings.model, later] }
    : { model: settings.model, offered: [settings.model] }

const choices = (
  id: EnvironmentId,
  { project, projectName }: ThreadDetail,
  additional: ReadonlyArray<ProjectChoice>,
  { model, offered }: ReturnType<typeof catalog>,
) => ({
  ...settings,
  model,
  host: host(id),
  projects: [{ path: project, name: projectName }, ...additional],
  models: offered.map((name) => ({
    id: name,
    name,
    provider: 'Codex',
    thinkingLevels: ['medium'],
    speeds: ['standard'],
    contextWindow: 272_000,
  })),
  accounts: [],
  quotas: {},
})

const checkout = (
  payload: unknown,
  thread: ThreadDetail,
  projects: ReadonlyArray<ProjectChoice>,
) => {
  const path = Predicate.hasProperty(payload, 'project') ? payload.project : undefined
  const choice = projects.find((project) => project.path === path)

  return {
    project: choice?.path ?? thread.project,
    current: null,
    branches: [],
    worktrees: [],
    remoteProject: { owner: 'team', name: choice?.name ?? thread.projectName },
  }
}

const inputId = (payload: unknown) =>
  Predicate.hasProperty(payload, 'inputId') ? payload.inputId : undefined

const commands = (
  request: Command,
  thread: ThreadDetail,
  projects: ReadonlyArray<ProjectChoice>,
  revised: boolean,
) => {
  const { id, rpc } = request

  switch (rpc.tag) {
    case 'GetNewChat':
      return choices(id, thread, projects, catalog(id, revised))
    case 'GetProjectCheckout':
      return checkout(rpc.payload, thread, projects)
    case 'GetThreadRules':
      return { inactivityDays: null, merged: false, coordination: true }
    case 'GetProviderUsage':
      return { accounts: [] }
    case 'GetThreadLocation':
      return { path: thread.project, branch: 'main' }
    case 'ListProjects':
    case 'ListSkills':
      return []
    case 'SubmitThreadInput':
      return inputId(rpc.payload)
    default:
      return undefined
  }
}

const starts = new Set(['CreateThread', 'CreateThreadInGroup', 'GetRemoteThreadStart'])

const remote = (other: ThreadDetail, id: EnvironmentId): ThreadDetail => ({
  ...other,
  ...(document.body.hasAttribute('data-grouped') && { group: release }),
  host: host(id),
  status: id === first ? 'Running' : 'Idle',
  title: id === first ? 'Review checkout' : 'Index invoices',
  timeline: [
    {
      _tag: 'Message',
      sequence: 1,
      role: 'User',
      text: id === first ? 'Check the new checkout.' : 'Build an invoice index.',
      sentAt: other.lastActivityAt ?? 0,
    },
  ],
})

export const fixtureNodes = (other: ThreadDetail) => {
  const preparation = document.body.hasAttribute('data-preparation')
  const listeners = new Set<Parameters<DesktopNodeBridge['subscribe']>[0]>()
  const deliver = (event: DesktopNodeEvent) => listeners.forEach((listen) => listen(event))
  const connections = new Map<EnvironmentId, Connect>()
  const sent: Array<Command> = []
  let held: DesktopNodeEvent | undefined
  let prepared = false
  let revised = false

  document.addEventListener('default', () => {
    revised = true
  })

  const signal = (request: Connect, state: 'Online' | 'Offline' | 'Revalidate') =>
    deliver({
      ...request,
      _tag: 'State',
      state,
      generation: crypto.randomUUID(),
      ...(state === 'Revalidate' && { reason: 'Pairing' }),
      ...(state === 'Offline' && { reason: 'Connection' }),
    })

  document.addEventListener('offline', () => {
    const connection = connections.get(first)

    if (connection) {
      signal(connection, 'Offline')
    }
  })

  document.addEventListener('expire', () => {
    const connection = connections.get(first)

    if (connection) {
      signal(connection, 'Revalidate')
    }
  })

  document.addEventListener('deliver', () => {
    if (held) {
      prepared ||= preparation && held._tag === 'Prepared'

      deliver(held)
    }
  })

  const record = (request: Command) => {
    sent.push(request)

    document.body.dataset.sent = JSON.stringify(sent)
  }

  const command = (request: Command) => {
    const { tag } = request.rpc

    if (starts.has(tag)) {
      const answer = reply(request, reserved)

      record(request)

      if (tag === 'GetRemoteThreadStart') {
        deliver(answer)
      } else {
        held = answer
      }

      return
    }

    const studio = preparation && request.id === first
    const extra = studio ? [billing, ...(prepared ? [preparedProject] : [])] : []
    const answer = reply(request, commands(request, other, extra, revised))

    if (tag === 'SubmitThreadInput') {
      record(request)

      held = answer
    } else {
      deliver(answer)

      if (studio && prepared && tag === 'GetNewChat') {
        document.body.dataset.preparationRefreshed = 'true'
      }
    }
  }

  const watch = (request: Extract<DesktopNodeRequest, { _tag: 'Watch' }>) => {
    const thread = remote(other, request.id)

    const secondThread: ThreadDetail = {
      ...thread,
      id: audit,
      title: 'Audit deployment',
      status: 'Idle',
      timeline: thread.timeline.map((entry) =>
        entry._tag === 'Message' ? { ...entry, text: 'Audit the second checkout.' } : entry,
      ),
    }

    const studio = preparation && request.id === first
    const frame = (value: unknown) => deliver({ ...request, _tag: 'Frame', value })

    if (request.rpc.tag === 'WatchWorkspace') {
      frame({ threads: studio ? [thread, secondThread] : [thread], preview: false })
    }

    if (request.rpc.tag === 'WatchThread') {
      const id = Predicate.hasProperty(request.rpc.payload, 'id')
        ? request.rpc.payload.id
        : undefined

      const started = id === reserved && { id: reserved, title: 'Started once' }

      frame({
        _tag: 'Detail',
        thread: studio && id === audit ? secondThread : { ...thread, ...started },
      })
    }
  }

  let ids = location.search === '?desktop' ? [] : [first, second, legacy]

  document.addEventListener('unregister', () => {
    ids = []
  })

  document.addEventListener('register', () => {
    ids = [first]
  })

  const connect = (request: Connect) => {
    if (request.id === legacy) {
      signal(request, 'Revalidate')

      return
    }

    connections.set(request.id, request)

    signal(request, 'Online')
  }

  const preparedPath = (id: EnvironmentId) =>
    preparation && id === first ? preparedProject.path : other.project

  const handle = (request: DesktopNodeRequest) => {
    switch (request._tag) {
      case 'List':
        deliver({
          _tag: 'Listed',
          key: request.key,
          ids,
        })

        break
      case 'Connect':
        connect(request)

        break
      case 'Cancel':
      case 'Ack':
      case 'Wake':
        break
      case 'Command':
        command(request)

        break
      case 'Watch':
        watch(request)

        break
      case 'Disconnect':
        connections.delete(request.id)

        document.body.dataset.connected = String(connections.size)

        break
      case 'Prepare':
        held = {
          ...request,
          _tag: 'Prepared',
          project: preparedPath(request.id),
        }

        document.body.dataset.prepared = request.id

        break
    }
  }

  const nodes = desktopNodes({
    send: (request) => queueMicrotask(() => handle(request)),
    subscribe: (listen) => {
      listeners.add(listen)

      return () => listeners.delete(listen)
    },
  })

  if (!nodes) {
    throw new Error('No desktop bridge')
  }

  return {
    ...nodes,
    connection: (id: EnvironmentId) =>
      Layer.merge(
        nodes.connection(id),
        Layer.effectDiscard(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              document.body.dataset.retired = String(Number(document.body.dataset.retired ?? 0) + 1)
            }),
          ),
        ),
      ),
  }
}

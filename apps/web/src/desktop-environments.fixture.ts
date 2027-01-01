import type {
  DesktopNodeBridge,
  DesktopNodeEvent,
  DesktopNodeRequest,
} from '@harness/contracts/desktop-nodes'
import { EnvironmentId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Predicate } from 'effect'

import { desktopNodes } from './workspace/services/DesktopConnection.ts'

const first = EnvironmentId.make('bcf179fe-3e16-428f-9194-fe42f314e454')
const second = EnvironmentId.make('3a8c540b-626c-4d7d-a6e0-fd2927b86185')
const legacy = EnvironmentId.make('4d10e426-6254-4d10-aff5-eeead036cad1')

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

const host = (id: EnvironmentId) => (id === first ? 'Studio' : 'Build')

const choices = (id: EnvironmentId, { project, projectName }: ThreadDetail) => ({
  ...settings,
  host: host(id),
  projects: [{ path: project, name: projectName }],
  models: [
    {
      id: settings.model,
      name: settings.model,
      provider: 'Codex',
      thinkingLevels: ['medium'],
      speeds: ['standard'],
      contextWindow: 272_000,
    },
  ],
  accounts: [],
  quotas: {},
})

const commands = (request: Command, thread: ThreadDetail) => {
  const { id, rpc } = request

  switch (rpc.tag) {
    case 'GetNewChat':
      return choices(id, thread)
    case 'GetProjectCheckout':
      return {
        project: thread.project,
        current: null,
        branches: [],
        worktrees: [],
        remoteProject: { owner: 'team', name: thread.projectName },
      }
    case 'GetThreadRules':
      return { inactivityDays: null, merged: false, coordination: true }
    case 'GetProviderUsage':
      return { accounts: [] }
    case 'ListSkills':
      return []
    case 'SubmitThreadInput':
      return Predicate.hasProperty(rpc.payload, 'inputId') ? rpc.payload.inputId : undefined
    case 'CreateThread':
      return ThreadId.make('reserved')
    default:
      return undefined
  }
}

const remote = (other: ThreadDetail, id: EnvironmentId): ThreadDetail => ({
  ...other,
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
  const listeners = new Set<Parameters<DesktopNodeBridge['subscribe']>[0]>()
  const deliver = (event: DesktopNodeEvent) => listeners.forEach((listen) => listen(event))
  const connections = new Map<EnvironmentId, Connect>()
  const sent: Array<Command> = []
  let held: DesktopNodeEvent | undefined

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
      deliver(held)
    }
  })

  const command = (request: Command) => {
    const answer = reply(request, commands(request, other))

    if (request.rpc.tag === 'SubmitThreadInput' || request.rpc.tag === 'CreateThread') {
      sent.push(request)

      document.body.dataset.sent = JSON.stringify(sent)

      held = answer
    } else {
      deliver(answer)
    }
  }

  const watch = (request: Extract<DesktopNodeRequest, { _tag: 'Watch' }>) => {
    const thread = remote(other, request.id)
    const frame = (value: unknown) => deliver({ ...request, _tag: 'Frame', value })

    if (request.rpc.tag === 'WatchWorkspace') {
      frame({ threads: [thread], preview: false })
    }

    if (request.rpc.tag === 'WatchThread') {
      frame({ _tag: 'Detail', thread })
    }
  }

  const ids = location.search === '?desktop' ? [] : [first, second, legacy]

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
        connections.set(request.id, request)

        signal(request, request.id === legacy ? 'Revalidate' : 'Online')

        break
      case 'Command':
        command(request)

        break
      case 'Watch':
        watch(request)

        break
      case 'Cancel':
      case 'Ack':
      case 'Disconnect':
        break
      case 'Prepare':
        held = { ...request, _tag: 'Prepared', project: other.project }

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

  return nodes
}

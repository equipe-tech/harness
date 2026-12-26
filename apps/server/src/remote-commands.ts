import { join, sep } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'

const reaches = ['Project', 'OpenInProject', 'Checkout'] as const

export type RemoteCommand = {
  readonly thread: ThreadId
  readonly cwd: string
  readonly reach: (typeof reaches)[number]
}

type Listener = (command: RemoteCommand) => void

type Reach = RemoteCommand['reach']

const reopening = new Set(['reopen'])

const writing = new Set([
  'create',
  'new',
  'merge',
  'close',
  'ready',
  'edit',
  'review',
  'revert',
  'update-branch',
])

const requestWrites = /\b(?:POST|PUT|PATCH|DELETE|mutation)\b/u

const after = (words: ReadonlyArray<string>, name: string) => {
  const index = words.indexOf(name)

  return index < 0 ? [] : words.slice(index + 1)
}

const stepReach = (words: ReadonlyArray<string>, writesRequest: boolean): Reach | undefined => {
  const gitHub = after(words, 'gh')
  const pullRequest = after(gitHub, 'pr')

  if (pullRequest.some((word) => reopening.has(word))) {
    return 'Project'
  }

  if (pullRequest.some((word) => writing.has(word)) || (writesRequest && gitHub.includes('api'))) {
    return 'OpenInProject'
  }

  const git = after(words, 'git')

  return git.includes('push') && !git.includes('stash') ? 'Checkout' : undefined
}

export const remoteReach = (command: string): Reach | undefined => {
  const writesRequest = requestWrites.test(command)

  const found = new Set(
    command.split(/[\n;|&]/u).map((step) => stepReach(step.match(/[\w-]+/gu) ?? [], writesRequest)),
  )

  return reaches.find((reach) => found.has(reach))
}

export const commandCheckout = <Row extends { readonly id: ThreadId; readonly cwd: string }>(
  { cwd, thread }: RemoteCommand,
  rows: ReadonlyArray<Row>,
): Row | undefined => {
  const [nearest] = rows
    .filter((row) => cwd === row.cwd || cwd.startsWith(join(row.cwd, sep)))
    .toSorted((left, right) => right.cwd.length - left.cwd.length)

  return nearest ?? rows.find(({ id }) => id === thread)
}

export const makeRemoteCommands = () => {
  const listeners = new Set<Listener>()

  return {
    ended: (command: RemoteCommand) => {
      for (const listener of listeners) {
        listener(command)
      }
    },
    subscribe: (listener: Listener) => {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type RemoteCommands = ReturnType<typeof makeRemoteCommands>

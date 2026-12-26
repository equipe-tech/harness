import type { ThreadId } from '@harness/contracts/ids'

export type RemoteCommand = {
  readonly thread: ThreadId
  readonly cwd: string
  readonly reach: 'Checkout' | 'OpenInProject' | 'Project'
}

type Listener = (command: RemoteCommand) => void

const pushes = /\bgit\b(?![^\n;|&]*\bstash\b)[^\n;|&]*\bpush\b/u

const pullRequestWrites = [
  /\bgh\b[^\n;|&]*\bpr\b[^\n;|&]*\b(?:create|new|merge|close|ready|edit|review|revert|update-branch)\b/u,
  /\bgh\b[^\n;|&]*\bapi\b[\s\S]*\b(?:POST|PUT|PATCH|DELETE|mutation)\b/u,
]

const reopens = /\bgh\b[^\n;|&]*\bpr\b[^\n;|&]*\breopen\b/u

export const remoteReach = (command: string): RemoteCommand['reach'] | undefined => {
  if (reopens.test(command)) {
    return 'Project'
  }

  if (pullRequestWrites.some((pattern) => pattern.test(command))) {
    return 'OpenInProject'
  }

  return pushes.test(command) ? 'Checkout' : undefined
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

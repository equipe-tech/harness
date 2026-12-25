import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { RunId, ThreadId } from '@harness/contracts/ids'

type Turn = { readonly runId: RunId; readonly account: string; readonly state: string }

const maxTurns = 128

export const turnStateHeader = 'x-codex-turn-state'

export const makeTurnStates = () => {
  const turns = new Map<ThreadId, Turn>()

  const get = ({ threadId, runId }: ModelRequest, account: string) => {
    const turn = turns.get(threadId)

    return turn?.runId === runId && turn.account === account ? turn.state : undefined
  }

  const record = (request: ModelRequest, account: string, state: string | undefined) => {
    if (!state || get(request, account) !== undefined) {
      return
    }

    turns.delete(request.threadId)

    turns.set(request.threadId, { runId: request.runId, account, state })

    const oldest = turns.keys().next().value

    if (turns.size > maxTurns && oldest !== undefined) {
      turns.delete(oldest)
    }
  }

  return { get, record }
}

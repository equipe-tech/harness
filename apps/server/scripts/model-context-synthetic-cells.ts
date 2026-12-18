import type { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { Schema } from 'effect'

import type { Response, SyntheticThread } from './model-context-synthetic-thread.ts'

type NestedCall = {
  readonly name: string
  readonly arguments: Schema.Json
  readonly outcome: ToolOutcome
  readonly session?: boolean
}

type CellPlan = {
  readonly calls: ReadonlyArray<NestedCall>
  readonly ending: 'Completed' | 'Failed' | 'Yielded' | 'Crashed'
  readonly images?: ReadonlyArray<InputAttachment>
  readonly legacy?: boolean
}

type CellCall = {
  readonly cellId: CellId
  readonly toolCallId: ToolCallId
  readonly sessions: ReadonlyArray<number>
}

const sessionCall = (): NestedCall => ({
  name: 'exec_command',
  arguments: { cmd: 'bun run dev --watch', yield_time_ms: 1000 },
  outcome: { _tag: 'Cancelled' },
  session: true,
})

const script = (calls: ReadonlyArray<NestedCall>) =>
  calls.length === 0
    ? 'console.log(state.summary)'
    : calls
        .map(
          (call, index) =>
            `const step${index} = await tools.${call.name}(${JSON.stringify(call.arguments)})`,
        )
        .join('\n')

const deliveryOutcome = (
  ending: CellPlan['ending'],
  cellId: CellId,
  output: string,
  missing: string,
): ToolOutcome => {
  if (ending === 'Failed') {
    return {
      _tag: 'Failed',
      message: `Script failed on line 3: ${missing} is not defined\n${output}`,
    }
  }

  return {
    _tag: 'Completed',
    content:
      ending === 'Yielded'
        ? `Script running with cell ID ${cellId}\n${output}`
        : `Script completed.\n${output}`,
  }
}

export const makeSyntheticCells = (thread: SyntheticThread) => {
  const { text, cells, unfinished, append } = thread

  const workCall = (): NestedCall => {
    const path = text.source()

    switch (text.between(0, 3)) {
      case 0:
        return {
          name: 'read',
          arguments: { path },
          outcome: { _tag: 'Completed', content: text.sourceText(text.between(400, 2600)) },
        }
      case 1:
        return {
          name: 'search',
          arguments: { pattern: text.word(), path: path.split('/').slice(0, 2).join('/') },
          outcome: {
            _tag: 'Completed',
            content: Array.from(
              { length: text.between(2, 12) },
              () => `${text.source()}:${text.between(1, 400)}: ${text.prose(60)}`,
            ).join('\n'),
          },
        }
      case 2:
        return {
          name: 'apply_patch',
          arguments: {
            input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-${text.prose(40)}\n+${text.prose(40)}\n*** End Patch`,
          },
          outcome: {
            _tag: 'Completed',
            content: `Success. Updated the following files:\nM ${path}`,
          },
        }
      default:
        return {
          name: 'exec_command',
          arguments: { cmd: `bun test ./${path}` },
          outcome: {
            _tag: 'Completed',
            content: {
              wall_time_seconds: text.between(1, 90) / 10,
              original_token_count: text.between(20, 900),
              truncated_tokens: 0,
              output: text.prose(text.between(80, 900)),
              exit_code: text.chance(0.8) ? 0 : 1,
            },
          },
        }
    }
  }

  const workCalls = (count: number) => Array.from({ length: count }, workCall)

  const sessionOutcome = (session: number): ToolOutcome => ({
    _tag: 'Completed',
    content: {
      wall_time_seconds: 1,
      original_token_count: 40,
      truncated_tokens: 0,
      output: text.prose(120),
      session_id: session,
    },
  })

  const nested = (runId: RunId, cellId: CellId, calls: ReadonlyArray<NestedCall>, crash: boolean) =>
    calls.flatMap((call, index) => {
      const toolCallId = thread.nestedCallId()
      const line = index * 2 + 1

      append({
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: { cellId, line, name: call.name, arguments: call.arguments },
      })

      if (crash && index === calls.length - 1) {
        unfinished.push({ runId, toolCallId, nested: { cellId, line } })

        return []
      }

      const session = call.session ? thread.openSession(runId) : undefined

      append({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: session === undefined ? call.outcome : sessionOutcome(session),
        nested: { cellId, line },
      })

      return session === undefined ? [] : [session]
    })

  const settle = (response: Response, toolCallId: ToolCallId, cellId: CellId, plan: CellPlan) => {
    const { runId } = response
    const cell = cells.get(cellId)

    if (plan.ending === 'Crashed') {
      unfinished.push({ runId, toolCallId })

      return
    }

    if (plan.ending !== 'Yielded') {
      if (cell && !cell.ended) {
        append({
          _tag: 'CellEnded',
          runId,
          cellId,
          status: plan.ending,
          ...(cell.replayOf && { replayOf: cell.replayOf }),
        })
      }

      cells.delete(cellId)
    }

    const outcome = deliveryOutcome(
      plan.ending,
      cellId,
      text.prose(text.between(100, 2400)),
      text.word(),
    )

    append({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome,
      ...(!plan.legacy && {
        cellDelivery: {
          cellId,
          status: plan.ending === 'Yielded' ? 'Yielded' : 'Collected',
          ...(plan.images && { images: plan.images }),
        },
      }),
    })
  }

  const exec = (response: Response, plan: CellPlan): CellCall => {
    const { runId } = response
    const toolCallId = thread.call(response, 'exec', { code: script(plan.calls) }, true)
    const cellId = thread.cellId()

    append(
      { _tag: 'ToolCallStarted', runId, toolCallId },
      { _tag: 'CellStarted', runId, cellId, toolCallId },
    )

    cells.set(cellId, { runId, ended: undefined })

    const sessions = nested(runId, cellId, plan.calls, plan.ending === 'Crashed')

    settle(response, toolCallId, cellId, plan)

    return { cellId, toolCallId, sessions }
  }

  const wait = (response: Response, cellId: CellId, plan: CellPlan, replay = false): CellCall => {
    const { runId } = response

    const toolCallId = thread.call(
      response,
      'wait',
      replay
        ? { cell_id: cellId, replay_code: script(plan.calls) }
        : { cell_id: cellId, yield_time_ms: 30_000 },
    )

    append({ _tag: 'ToolCallStarted', runId, toolCallId })

    const target = replay ? thread.cellId() : cellId

    if (replay) {
      append({ _tag: 'CellStarted', runId, cellId: target, toolCallId, replayOf: cellId })

      cells.set(target, { runId, replayOf: cellId, ended: undefined })
    }

    const sessions = nested(runId, target, plan.calls, plan.ending === 'Crashed')

    settle(response, toolCallId, target, plan)

    return { cellId: target, toolCallId, sessions }
  }

  const endCell = (cellId: CellId, status: 'Completed' | 'Failed' = 'Completed') => {
    const cell = cells.get(cellId)

    if (cell === undefined || cell.ended) {
      throw new Error(`Cell ${cellId} is not running`)
    }

    cell.ended = status

    return append({
      _tag: 'CellEnded',
      runId: cell.runId,
      cellId,
      status,
      ...(cell.replayOf && { replayOf: cell.replayOf }),
    })
  }

  const restart = () => {
    const calls = unfinished.splice(0)

    const recovered: Array<ThreadEventData> = [
      ...calls.filter(({ nested: inner }) => inner === undefined),
      ...calls.filter(({ nested: inner }) => inner !== undefined),
    ].map((call) => ({
      _tag: 'ToolCallFinished',
      ...call,
      outcome: { _tag: 'InterruptedByRestart' },
    }))

    for (const [cellId, cell] of cells) {
      const replayOf = cell.replayOf && { replayOf: cell.replayOf }

      recovered.push(
        cell.ended
          ? { _tag: 'CellOutputLost', runId: cell.runId, cellId, status: cell.ended, ...replayOf }
          : {
              _tag: 'CellEnded',
              runId: cell.runId,
              cellId,
              status: 'InterruptedByRestart',
              ...replayOf,
            },
      )

      cells.delete(cellId)
    }

    return append(...recovered)
  }

  const work = (response: Response) => {
    if (text.chance(0.7)) {
      thread.think(response, text.between(100, 700))
    }

    if (text.chance(0.5)) {
      thread.say(response, text.between(80, 500))
    }

    return exec(response, {
      calls: workCalls(text.between(1, 3)),
      ending: text.chance(0.08) ? 'Failed' : 'Completed',
    })
  }

  return { workCalls, sessionCall, exec, wait, endCell, restart, work }
}

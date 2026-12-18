import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { ResponseDecision, RunFailure, ThreadEventData } from '@harness/contracts/thread-event'

import type { Response, SyntheticThread, Wait } from './model-context-synthetic-thread.ts'

type OpenTask = {
  readonly runId: RunId
  readonly worker: ThreadId
  pending: ToolCallId | undefined
}

export const makeSyntheticWaits = (thread: SyntheticThread) => {
  const { text, cells, append } = thread
  const tasks = new Map<ToolCallId, OpenTask>()
  const questions = new Map<RunId, ToolCallId>()

  const ask = (response: Response, asked: ReadonlyArray<Question>) => {
    const toolCallId = thread.call(response, 'ask', { questions: asked })

    response.waits.push({
      _tag: 'QuestionAsked',
      runId: response.runId,
      toolCallId,
      questions: asked,
    })
  }

  const delegate = (response: Response) => {
    const task = text.prose(text.between(120, 500))
    const toolCallId = thread.call(response, 'delegate', { task })
    const worker = ThreadId.make(text.uuid())

    response.waits.push({ _tag: 'TaskDelegated', runId: response.runId, toolCallId, worker, task })

    return toolCallId
  }

  const message = (response: Response, task: ToolCallId) => {
    const worker = tasks.get(task)?.worker

    if (worker === undefined) {
      throw new Error(`No open task ${task}`)
    }

    const said = text.prose(text.between(60, 300))
    const toolCallId = thread.call(response, 'message_worker', { worker, text: said })

    response.waits.push({
      _tag: 'WorkerMessaged',
      runId: response.runId,
      toolCallId,
      worker,
      text: said,
    })
  }

  const register = (wait: Wait) => {
    if (wait._tag === 'QuestionAsked') {
      questions.set(wait.runId, wait.toolCallId)

      return
    }

    if (wait._tag === 'TaskDelegated') {
      tasks.set(wait.toolCallId, {
        runId: wait.runId,
        worker: wait.worker,
        pending: wait.toolCallId,
      })

      return
    }

    for (const task of tasks.values()) {
      if (task.worker === wait.worker) {
        task.pending = wait.toolCallId
      }
    }
  }

  const end = (response: Response, decision?: ResponseDecision) => {
    thread.end(response, decision)

    response.waits.forEach(register)
  }

  const question = (): ReadonlyArray<Question> => [
    {
      header: 'Choice',
      question: `Which ${text.word()} should the ${text.word()} keep?`,
      field: 'SingleChoice',
      options: [{ label: text.word() }, { label: `${text.word()} ${text.word()}` }],
    },
  ]

  const answer = (runId: RunId) => {
    const toolCallId = questions.get(runId)

    if (toolCallId === undefined) {
      throw new Error(`No open question in run ${runId}`)
    }

    const label = text.word()
    const replied = `Which ${text.word()} should the ${text.word()} keep?\nChosen: "${label}"`

    questions.delete(runId)

    return append(
      {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId: InputId.make(text.uuid()),
        text: replied,
        reply: { _tag: 'Answered', answers: [{ choices: [label] }] },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: replied },
      },
    )
  }

  const reply = (task: ToolCallId, asked?: ReadonlyArray<Question>) => {
    const open = tasks.get(task)
    const pending = open?.pending

    if (open === undefined || pending === undefined) {
      throw new Error(`No pending call for task ${task}`)
    }

    const { runId, worker } = open

    if (asked) {
      open.pending = undefined

      return append(
        { _tag: 'TaskAsked', runId, toolCallId: task, questions: asked },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: pending,
          outcome: {
            _tag: 'Completed',
            content: [`Worker ${worker} asks:`, ...asked.map((entry) => entry.question)].join(
              '\n\n',
            ),
          },
        },
      )
    }

    tasks.delete(task)

    return append(
      { _tag: 'TaskFinished', runId, toolCallId: task },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: pending,
        outcome: {
          _tag: 'Completed',
          content: `Worker ${worker} finished:\n\n${text.prose(text.between(200, 1200))}`,
        },
      },
    )
  }

  const closeTasks = (runId: RunId) =>
    Array.from(tasks).flatMap(([toolCallId, task]): ReadonlyArray<ThreadEventData> => {
      if (task.runId !== runId) {
        return []
      }

      tasks.delete(toolCallId)

      return [
        { _tag: 'TaskFinished', runId, toolCallId },
        ...(task.pending
          ? [
              {
                _tag: 'ToolCallFinished',
                runId,
                toolCallId: task.pending,
                outcome: { _tag: 'Cancelled' },
              } as const,
            ]
          : []),
      ]
    })

  const releaseCells = (runId: RunId) =>
    Array.from(cells).flatMap(([cellId, cell]): ReadonlyArray<ThreadEventData> => {
      if (cell.runId !== runId) {
        return []
      }

      cells.delete(cellId)

      return cell.ended
        ? []
        : [
            {
              _tag: 'CellEnded',
              runId,
              cellId,
              status: 'Interrupted',
              ...(cell.replayOf && { replayOf: cell.replayOf }),
            },
          ]
    })

  const endRun = (runId: RunId, failure?: RunFailure) => {
    questions.delete(runId)

    return append(
      ...releaseCells(runId),
      ...closeTasks(runId),
      failure ? { _tag: 'RunEnded', runId, failure } : { _tag: 'RunEnded', runId },
    )
  }

  const cancel = (runId: RunId) => {
    const pending = questions.get(runId)

    questions.delete(runId)

    append(
      ...closeTasks(runId),
      ...(pending
        ? [
            {
              _tag: 'ToolCallFinished',
              runId,
              toolCallId: pending,
              outcome: { _tag: 'Cancelled' },
            } as const,
          ]
        : []),
      { _tag: 'RunCancelled', runId },
    )

    return append(...releaseCells(runId))
  }

  return { ask, delegate, message, end, question, answer, reply, endRun, cancel }
}

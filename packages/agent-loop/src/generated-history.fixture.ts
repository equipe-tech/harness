import { CellId, InputId, ResponseId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'

import { imageAttachment } from './attachment.fixture.ts'

type Data = ReadonlyArray<ThreadEventData>

type Call = { readonly runId: RunId; readonly toolCallId: ToolCallId }

type ToolCall = Extract<TurnItem, { _tag: 'ToolCall' }>

export const seededRandom = (seed: number) => {
  let state = seed

  const next = () => {
    state = (state + 0x6d_2b_79_f5) | 0

    const mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    const spread = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed

    return ((spread ^ (spread >>> 14)) >>> 0) / 4_294_967_296
  }

  return {
    below: (limit: number) => Math.floor(next() * limit),
    chance: (likelihood: number) => next() < likelihood,
  }
}

type Random = ReturnType<typeof seededRandom>

const worker = ThreadId.make('worker')

const question = {
  question: 'Which one?',
  field: 'ShortText',
  options: [],
} as const

const nestedRead = (call: Call, cellId: CellId, line: number, text: string): Data => {
  const toolCallId = ToolCallId.make(`${call.toolCallId}-nested-${line}`)
  const { runId } = call

  return [
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId,
      nested: { cellId, line, name: 'read', arguments: { path: `src/${line}.ts` } },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      nested: { cellId, line },
      outcome: { _tag: 'Completed', content: text },
    },
  ]
}

const cellExchange = (random: Random, call: Call, text: string, images: boolean): Data => {
  const { runId, toolCallId } = call
  const cellId = CellId.make(`cell-${toolCallId}`)
  const collected = random.chance(0.7)

  return [
    { _tag: 'CellStarted', runId, cellId, toolCallId },
    ...nestedRead(call, cellId, 1, text),
    ...(collected ? [{ _tag: 'CellEnded', runId, cellId, status: 'Completed' } as const] : []),
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: text },
      cellDelivery: {
        cellId,
        status: collected ? 'Collected' : 'Yielded',
        ...(images && { images: [imageAttachment] }),
      },
    },
  ]
}

export const generatedTurns = (random: Random) => {
  const uses = {
    images: random.chance(0.4),
    mentions: random.chance(0.4),
    tasks: random.chance(0.3),
    questions: random.chance(0.4),
    sessions: random.chance(0.3),
    cells: random.chance(0.7),
  }

  const calls: Array<Call> = []
  const opened: Array<Pick<Call, 'runId'> & { readonly sessionId: number }> = []
  const responses: Array<{ readonly runId: RunId; readonly responseId: ResponseId }> = []
  let serial = 0

  const text = () => `${(serial += 1)} "quoted" \n 文 ${'word '.repeat(random.below(60))}`

  const finish = ({ runId, toolCallId }: Call): Data => [
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: random.chance(0.8)
        ? { _tag: 'Completed', content: text() }
        : { _tag: 'Failed', message: text() },
    },
  ]

  const delegate = (call: Call): Data => [
    { _tag: 'TaskDelegated', ...call, worker, task: text() },
    ...(random.chance(0.6)
      ? [...finish(call), { _tag: 'TaskFinished', ...call } as const]
      : random.chance(0.5)
        ? finish(call)
        : []),
  ]

  const ask = (call: Call): Data => [
    { _tag: 'QuestionAsked', ...call, questions: [question] },
    { _tag: 'QuestionAnswered', ...call, inputId: InputId.make(`reply-${serial}`), text: text() },
    ...finish(call),
  ]

  const recent = <A>(values: ReadonlyArray<A>) =>
    values.at(-1 - random.below(random.chance(0.5) ? 3 : values.length))

  const session = (call: Call): Data => {
    const open = random.chance(0.5) ? recent(opened) : undefined

    if (open) {
      return [{ _tag: 'CommandSessionClosed', ...open, reason: 'Exited' }, ...finish(call)]
    }

    const started = { runId: call.runId, sessionId: (serial += 1) }

    opened.push(started)

    return [{ _tag: 'CommandSessionOpened', ...started }, ...finish(call)]
  }

  const complete = (call: Call): Data => {
    if (uses.tasks && random.chance(0.4)) {
      return delegate(call)
    }

    if (uses.questions && random.chance(0.2)) {
      return ask(call)
    }

    if (uses.sessions && random.chance(0.3)) {
      return session(call)
    }

    return uses.cells && random.chance(0.6)
      ? cellExchange(random, call, text(), uses.images && random.chance(0.5))
      : finish(call)
  }

  const items = (runId: RunId, last: boolean) => {
    const responseId = ResponseId.make(`response-${(serial += 1)}`)

    const made = Array.from({ length: last ? 0 : 1 + random.below(2) }, (_, index): Call => ({
      runId,
      toolCallId: ToolCallId.make(random.chance(0.05) ? 'repeated' : `call-${serial}-${index}`),
    }))

    calls.push(...made)

    responses.push({ runId, responseId })

    const item = (value: ToolCall | Extract<TurnItem, { _tag: 'AssistantText' }>) =>
      ({ _tag: 'ItemCompleted', runId, responseId, item: value }) as const

    const data: Data = [
      ...(random.chance(0.9) ? [item({ _tag: 'AssistantText', text: text() })] : []),
      ...made.flatMap(({ toolCallId }) => [
        item({ _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code: text() } }),
        { _tag: 'ToolCallStarted', runId, toolCallId } as const,
      ]),
    ]

    return { data, made, responseId }
  }

  const interrupted = (runId: RunId): Data => {
    const { data, responseId } = items(runId, false)

    return [
      ...data,
      {
        _tag: 'ResponseRetryScheduled',
        runId,
        responseId,
        reason: 'StreamFailed',
        attempt: 1,
        retryAt: 0,
      },
    ]
  }

  const response = (runId: RunId, model: string, last: boolean): Data => {
    const attempt = random.chance(0.15) ? interrupted(runId) : []
    const { data, made, responseId } = items(runId, last)

    return [
      ...attempt,
      ...data,
      {
        _tag: 'ResponseEnded',
        runId,
        responseId,
        model,
        usage: { input: random.below(4) * 900, output: 40, cacheRead: 0, cacheWrite: 0 },
        promptCharacters: 100 + random.below(50),
      },
      ...made.flatMap(complete),
    ]
  }

  const input = (inputId: InputId): Data => [
    {
      _tag: 'InputQueued',
      inputId,
      delivery: 'Interrupt',
      text: `@Worker ${text()}`,
      attachments: uses.images && random.chance(0.4) ? [imageAttachment] : [],
      mentions:
        uses.mentions && random.chance(0.4)
          ? [{ start: 0, end: 7, target: { _tag: 'Worker', thread: worker } }]
          : [],
    },
  ]

  const late = (runId: RunId): Data => {
    const call = recent(calls)
    const answered = recent(responses)

    return [
      ...(call && uses.cells && random.chance(0.2)
        ? [
            {
              _tag: 'CellStarted',
              runId,
              cellId: CellId.make(`late-${(serial += 1)}`),
              toolCallId: call.toolCallId,
            } as const,
          ]
        : []),
      ...(call && random.chance(0.5) ? finish(call) : []),
      ...(answered && random.chance(0.5)
        ? [
            {
              _tag: 'ItemCompleted',
              ...answered,
              item: { _tag: 'AssistantText', text: text() },
            } as const,
          ]
        : []),
    ]
  }

  const ending = (runId: RunId): Data => {
    const file = { path: 'app/AGENTS.md', text: text(), changed: false }

    return random.chance(0.8)
      ? [{ _tag: 'RunEnded', runId }]
      : [
          { _tag: 'InstructionsLoaded', runId, files: [file] },
          { _tag: 'RunCancelled', runId },
        ]
  }

  return { ending, input, late, response }
}

import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'
import type { ToolOutcome } from '../../packages/contracts/src/turn-item.ts'

export type ObservedCall = {
  readonly name: string
  readonly nested: boolean
  readonly input: string
  readonly outcome: ToolOutcome['_tag'] | 'Unfinished'
  readonly message: string
  readonly output: string
}

export type Transcript = {
  readonly calls: ReadonlyArray<ObservedCall>
  readonly answer: string
  readonly ended: boolean
  readonly responses: number
  readonly outputTokens: number
}

const text = (value: unknown) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))

const outputLimit = 20_000

const completedOutput = (outcome: ToolOutcome | undefined) => {
  if (outcome?._tag !== 'Completed') {
    return ''
  }

  const { content } = outcome

  const output =
    typeof content === 'object' && content !== null && 'output' in content
      ? content.output
      : content

  const printed = text(output)

  return printed.length <= outputLimit
    ? printed
    : `${printed.slice(0, outputLimit / 2)}\n[...]\n${printed.slice(-outputLimit / 2)}`
}

const outcomes = (events: ReadonlyArray<ThreadEvent>) =>
  new Map(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' ? [[event.toolCallId, event.outcome] as const] : [],
    ),
  )

const startedCall = (event: ThreadEvent) => {
  if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
    const { toolCallId, name, arguments: input } = event.item

    return { toolCallId, name, input, nested: false }
  }

  if (event._tag === 'ToolCallStarted' && event.nested) {
    const { name, arguments: input } = event.nested

    return { toolCallId: event.toolCallId, name, input, nested: true }
  }

  return undefined
}

export const observe = (events: ReadonlyArray<ThreadEvent>): Transcript => {
  const finished = outcomes(events)

  const calls = events.flatMap((event): ReadonlyArray<ObservedCall> => {
    const call = startedCall(event)

    if (!call) {
      return []
    }

    const { toolCallId, name, input, nested } = call
    const outcome = finished.get(toolCallId)

    return [
      {
        name,
        nested,
        input: text(input),
        outcome: outcome?._tag ?? 'Unfinished',
        message: outcome?._tag === 'Failed' ? outcome.message : '',
        output: completedOutput(outcome),
      },
    ]
  })

  const responses = events.filter((event) => event._tag === 'ResponseEnded')

  const answer = events.findLast(
    (event) => event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText',
  )

  const last = events.findLast((event) => event._tag === 'RunEnded')

  return {
    calls,
    answer:
      answer?._tag === 'ItemCompleted' && answer.item._tag === 'AssistantText'
        ? answer.item.text
        : '',
    ended: last !== undefined && last.failure === undefined,
    responses: responses.length,
    outputTokens: responses.reduce((sum, { usage }) => sum + (usage?.output ?? 0), 0),
  }
}

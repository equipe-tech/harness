import type { ModelMessage } from '@harness/agent-loop/thread-projections'

const notePatterns = [
  ['summary', /^# Compacted history/u],
  ['cancellation', /^The user cancelled the run\. Tools may have partly run, and/u],
  [
    'cancellationWithSessions',
    /^The user cancelled the run\. Tools may have partly run\. The run left/u,
  ],
  ['lostSession', /^Harness no longer holds command session/u],
  ['interruptedReplay', /^Restart interrupted historical cell/u],
  ['interruptedCell', /^Restart interrupted cell/u],
  ['lostReplayOutput', /Restart lost its uncollected output\. No live tools ran/u],
  ['lostOutput', /Restart lost its uncollected output\. Use wait/u],
  ['instructions', /^Directory instructions for paths/u],
  ['backgroundContinuation', /^Background work finished/u],
  ['continuation', /^The user asked you to continue/u],
  ['returnNotice', /previous worker calls? ha(?:s|ve) now returned/u],
] as const

const omissions = [
  ['modelWithoutImages', '(model does not accept images).]'],
  ['providerRejected', '(provider rejected images).]'],
  ['budgetReached', '(request image budget reached).]'],
] as const

type Tally = Record<string, number>

export const tally = (names: ReadonlyArray<string>): Tally =>
  Object.fromEntries(names.map((name) => [name, 0]))

export const bump = (counts: Tally, name: string, by = 1) => {
  counts[name] = (counts[name] ?? 0) + by
}

export const noteKinds = [...notePatterns.map(([kind]) => kind), 'other']

export const imageKinds = ['inputSent', 'cellSent', ...omissions.map(([kind]) => kind)]

const outcomeText = (message: ModelMessage) => {
  if (message._tag === 'UserMessage') {
    return message.text
  }

  if (message._tag !== 'ToolResult') {
    return ''
  }

  const { outcome } = message

  return outcome._tag === 'Failed'
    ? outcome.message
    : outcome._tag === 'Completed' && typeof outcome.content === 'string'
      ? outcome.content
      : ''
}

export const countMessages = (
  messages: ReadonlyArray<ModelMessage>,
  notes: Tally,
  images: Tally,
) => {
  for (const message of messages) {
    if (message._tag === 'RunNote') {
      bump(notes, notePatterns.find(([, pattern]) => pattern.test(message.text))?.[0] ?? 'other')

      continue
    }

    if (message._tag === 'UserMessage') {
      bump(images, 'inputSent', message.attachments.length)
    }

    if (message._tag === 'ToolResult') {
      bump(images, 'cellSent', message.attachments?.length ?? 0)
    }

    const text = outcomeText(message)

    for (const [kind, marker] of omissions) {
      bump(images, kind, text.split(marker).length - 1)
    }
  }
}

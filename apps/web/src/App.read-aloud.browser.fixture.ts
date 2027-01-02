import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { fakeSpeech } from './read-aloud/speech-engine.test-utils.ts'
import { DeviceSpeech } from './read-aloud/speech-engine.ts'
import { otherThread, parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'

const filler = (turn: number) =>
  Array.from({ length: 6 }, (_, line) => `Paragraph ${line} of answer ${turn}.`).join('\n\n')

const answer = [
  'Totals round **half to even**, so a total never drifts up over many invoices.',
  'The rule lives in `src/money/round.ts:12` and the total of each line uses it.',
  'The mean error is $e = 0$ for every total.',
  '| Case | Result |\n| --- | --- |\n| 2.5 | 2 |\n| 3.5 | 4 |',
  '- Keep the rule for each total\n- Remove the old helper',
].join('\n\n')

const timeline: ThreadDetail['timeline'] = Array.from({ length: 40 }, (_, index) => index + 1).map(
  (sequence) => ({
    _tag: 'Message',
    sequence,
    role: sequence % 2 === 1 ? 'User' : 'Assistant',
    text: sequence % 2 === 1 ? 'How do totals round?' : sequence === 40 ? answer : filler(sequence),
    sentAt: null,
  }),
)

const { runId: _run, ...idle } = parentThread

const thread: ThreadDetail = { ...idle, status: 'Idle', sequence: 40, timeline }

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

const speech = fakeSpeech()

document.addEventListener('speech-start', () => speech.start())

document.addEventListener('speech-word', (event) => {
  if ('detail' in event) {
    speech.say(String(event.detail))
  }
})

document.addEventListener('speech-list', () => {
  root.dataset['speaking'] = speech.speaking().join('|')
})

Effect.gen(function* () {
  const { app } = yield* sideChatServer([thread, otherThread])

  yield* BrowserHost.mountEffect(
    app(KeyValueStore.layerMemory).pipe(
      Component.provide(Layer.succeed(DeviceSpeech, speech.engine)),
    ),
    { selected: parentId },
    root,
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)

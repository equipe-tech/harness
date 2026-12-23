import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer, Stream } from 'effect'

import { CommandSessions } from './command-sessions.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import { makeWorkToolsLayer } from './work-tools.ts'

const ended: ProviderEvent = {
  _tag: 'ResponseEnded',
  stopReason: 'Stop',
  unfinished: false,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const runCell = async (code: string, cwd = process.cwd(), correction?: string) => {
  const exec: ProviderEvent = {
    _tag: 'ItemClosed',
    item: {
      _tag: 'ToolCall',
      name: 'exec',
      toolCallId: ToolCallId.make('run-command'),
      arguments: { code },
    },
  }

  const threadId = ThreadId.make('nested-work')

  const registry = makeWorkToolsLayer().pipe(
    Layer.provide([FileMutationLocks.layer, CommandSessions.layer]),
    Layer.provide(BunServices.layer),
  )

  const layer = AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge([
      registry,
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Run the command fixture.',
      }),
      Layer.succeed(ModelProvider, {
        models: [],
        stream: ({ messages }) =>
          messages.some((message) => message._tag === 'ToolResult')
            ? Stream.make(ended)
            : Stream.make(exec, ended),
      }),
    ]),
    Layer.provideMerge(ThreadStore.sqlite(':memory:')),
  )

  const events = await Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(threadId, 'Run the command.', 'Interrupt')

      if (correction) {
        yield* loop.submit(threadId, correction, 'Interrupt')
      }

      yield* loop.run(threadId)

      return yield* store.read(threadId)
    }).pipe(Effect.provide(layer), Effect.timeout('30 seconds')),
  )

  return { events }
}

test('recalls the events of the calling thread from a cell', async () => {
  const { events } = await runCell(
    `
    text(await tools.recall("command"))
    text(await tools.recall({ query: "command" }))
    const inputs = JSON.parse(await tools.recall({ userQuery: "command", includeFollowing: true }))
    for (const input of inputs.events) text([input.sequence, input.text].join("="))
    let next = { sequence: 1, through: 20, limit: 6 }
    while (next) {
      const page = JSON.parse(await tools.recall(next))
      for (const event of page.events) text([event.sequence, event.text].join("="))
      next = page.next
    }
  `,
    process.cwd(),
    'Use 84',
  )

  expect(
    events.find((event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'run-command'),
  ).toMatchObject({
    outcome: {
      _tag: 'Completed',
      content: [
        'Script completed.',
        '{"events":[{"sequence":1,"label":"user input","text":"Run the command."},{"sequence":2,"label":"user input","text":"Use 84","following":true}]}',
        'Page 1/1. Matching events: 1.',
        '',
        'Snippets are parts of stored events. Pass a sequence to read the full text.',
        '',
        '[1] user input',
        'Run the command.',
        '1=Run the command.',
        '2=Use 84',
        '1=Run th',
        '1=e comm',
        '1=and.',
        '2=Us',
        '2=e 84',
      ].join('\n'),
    },
  })
})

import { expect, test } from 'bun:test'

import type { CaptainRole } from '@harness/contracts/captain'
import { Effect, Layer, Result, Stream } from 'effect'

import {
  agentLoopLayer,
  exec,
  responseEnded,
  scriptedProvider,
  stop,
  submitAndRead,
} from '../../agent-loop/src/agent-loop.fixture.ts'
import { TaskDelegation } from '../../agent-loop/src/task-delegation.ts'
import { ToolRegistry } from '../../agent-loop/src/tool-registry.ts'
import type { Tool } from '../../agent-loop/src/tool-registry.ts'
import { makeWatchTool, ThreadWatches } from './watch-tool.ts'

const start = `
  const starts = [
    { action: 'start', kind: 'check', name: 'Deploy', command: 'touch file', timeout: 60 },
    { action: 'start', kind: 'pullRequest', until: 'checks', number: 7, timeout: 60 },
    { action: 'start', kind: 'room', until: 'post', timeout: 60 },
  ]
  for (const args of starts) {
    try { await tools.watch(args) } catch {}
  }
  text(await tools.watch({ action: 'list' }))
  text(await tools.watch({ action: 'cancel', id: 1 }))
  text(api('watch'))
`

const watchCell = async (captain?: CaptainRole) => {
  const started: Array<string> = []

  const watches = ThreadWatches.of({
    ...ThreadWatches.unavailable,
    start: (request) =>
      Effect.sync(() => {
        started.push(request.kind)

        return { id: 1, name: 'Room', deadline: 'later', room: { until: 'post' } }
      }),
    cancel: () => Effect.succeed(true),
  })

  const provider = scriptedProvider([
    () => Stream.make(exec('cell', start), responseEnded('ToolUse')),
    stop,
  ])

  await submitAndRead('Watch it.').pipe(
    Effect.provide(
      agentLoopLayer({
        provider: provider.layer,
        registry: ToolRegistry.layer([makeWatchTool(watches)]),
        settings: {
          model: 'stub',
          thinking: 'low',
          speed: 'fast',
          systemPrompt: 'Fixture prompt',
          captain,
        },
      }).pipe(Layer.provide(TaskDelegation.layer())),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const result = provider.requestAt(1).messages.at(-1)

  return {
    started,
    cell: provider.requestAt(0).tools[0]?.description ?? '',
    output:
      result?._tag === 'ToolResult' && result.outcome._tag === 'Completed'
        ? String(result.outcome.content)
        : '',
  }
}

const checkText = /"check"|Kind check|command/u

test.each(['Appointed', 'Former'] as const)(
  'a captain with the role %s starts and sees only watches that run no command',
  async (role) => {
    const { started, cell, output } = await watchCell(role)

    expect(started).toEqual(['pullRequest', 'room'])
    expect(output).toContain('[]\n{"id":1,"cancelled":true}')
    expect(output).toContain('Kind pullRequest waits for a GitHub pull request.')
    expect(output).toContain('Kind room listens in your group')
    expect(output).not.toMatch(checkText)
    expect(cell).toContain('tools.watch')
    expect(cell).not.toMatch(checkText)
  },
)

test('an ordinary coordinator still starts and sees a check', async () => {
  const { started, output } = await watchCell()

  expect(started).toEqual(['check', 'pullRequest', 'room'])
  expect(output).toMatch(checkText)
})

test('the tool of a captain refuses a check that the ordinary tool accepts', async () => {
  const tool = makeWatchTool(ThreadWatches.unavailable)

  const check = {
    action: 'start',
    kind: 'check',
    name: 'Deploy',
    command: 'touch file',
    timeout: 60,
  }

  const accepts = (candidate: Tool | undefined) =>
    Effect.runPromise(
      Effect.map(Effect.result(candidate?.prepare(check) ?? Effect.void), Result.isSuccess),
    )

  expect([await accepts(tool), await accepts(tool.forCaptain)]).toEqual([true, false])
})

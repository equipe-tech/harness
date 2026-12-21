import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

const code = `
const started = await tools.exec_command({
  stream_stdin: true, cmd: 'read word; printf "received:%s" "$word"', shell: '/bin/sh', login: false, yield_time_ms: 250,
});
const result = await tools.write_stdin({ session_id: started.session_id, chars: 'fixture\\n', yield_time_ms: 30000 });
text({exit_code: result.exit_code, output: result.output, truncated_tokens: result.truncated_tokens});`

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
  const offered: Array<ReadonlyArray<string>> = []
  let execDescription = ''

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
        stream: ({ messages, tools }) => {
          offered.push(tools.map(({ name }) => name))

          execDescription = tools.find(({ name }) => name === 'exec')?.description ?? ''

          return messages.some((message) => message._tag === 'ToolResult')
            ? Stream.make(ended)
            : Stream.make(exec, ended)
        },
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

  return { events, offered, execDescription }
}

test('discovers complete installed tool docs locally without invoking a tool', async () => {
  const { events, execDescription } = await runCell(`
    const names = api();
    names.length = 0;
    text({ stillListed: api().includes("read") });
    text(api("exec_command"));
    text(api("apply_patch"));
    text(api("background_command"));
    for (const name of ["ask", "delegate", "message_worker", "rename_branch", "toString"]) {
      try { api(name); } catch (error) { text(error.message); }
    }
  `)

  expect(execDescription).toContain('api("name")')
  expect(execDescription).toContain('tools.background_command(...) - see api("background_command")')
  expect(execDescription).not.toContain('*** Begin Patch')
  expect(execDescription).not.toContain('Keep stdin open')
  expect(events.filter((event) => event._tag === 'ToolCallStarted' && event.nested)).toEqual([])

  const result = events.find((event) => event._tag === 'ToolCallFinished')

  if (result?.outcome._tag !== 'Completed' || typeof result.outcome.content !== 'string') {
    throw new Error('Expected the cell to return the documentation.')
  }

  const docs = result.outcome.content

  expect(docs).toContain('{"stillListed":true}')
  expect(docs).toContain('Promise<{ wall_time_seconds: number; original_token_count: number;')
  expect(docs).toContain('stream_stdin: Keep stdin open for write_stdin.')
  expect(docs).toContain('tools.apply_patch(args: string | { input: string }): Promise<string>')
  expect(docs).toContain('*** Begin Patch\n*** Add File: new.txt')
  expect(docs).toContain('tools.background_command(args: { action: "start"; command: string;')
  expect(docs).toContain('lastLine: string }>>')
  expect(docs.match(/Unknown tool\./g)).toHaveLength(5)
})

test('passes a command session between nested tools inside one cell', async () => {
  const { events, offered, execDescription } = await runCell(code)

  expect(Buffer.byteLength(execDescription)).toBeLessThanOrEqual(4096)
  expect(execDescription).toContain('tools.write_stdin(')

  const commandResult =
    'type Result1 = { wall_time_seconds: number; original_token_count: number; truncated_tokens: number; output: string; session_id?: number; exit_code?: number }'

  expect(execDescription.split(commandResult)).toHaveLength(2)

  for (const name of ['exec_command', 'write_stdin']) {
    const line = execDescription.split('\n').find((entry) => entry.startsWith(`tools.${name}(`))

    expect(line?.endsWith('): Promise<Result1>')).toBe(true)
  }

  expect(execDescription).toMatch(
    /tools\.search\(args: \{ pattern: string;[^\n]*\}\): Promise<string>\n/,
  )

  expect(offered).toEqual([
    ['exec', 'wait', 'ask'],
    ['exec', 'wait', 'ask'],
  ])

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' && event.nested ? [event.nested.name] : [],
    ),
  ).toEqual(['exec_command', 'write_stdin'])

  expect(
    events.find((event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'run-command'),
  ).toMatchObject({
    outcome: {
      _tag: 'Completed',
      content:
        'Script completed.\n{"exit_code":0,"output":"received:fixture","truncated_tokens":0}',
    },
  })
})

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

test('applies a multiline raw patch from a cell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-cell-patch-'))

  try {
    const left = join(directory, 'left.txt')
    const right = join(directory, 'right.txt')

    await Bun.write(left, 'old left\n')

    await Bun.write(right, 'old right\n')

    await runCell(
      `await tools.apply_patch(\`*** Begin Patch
*** Update File: left.txt
@@
-old left
+new left
*** Update File: right.txt
@@
-old right
+new right
*** End Patch
\`)`,
      directory,
    )

    expect(await Bun.file(left).text()).toBe('new left\n')

    expect(await Bun.file(right).text()).toBe('new right\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

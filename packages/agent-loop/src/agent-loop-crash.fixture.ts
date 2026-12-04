import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  thread,
  testTool,
  toolCall,
  writeMarker,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'

const [database, marker] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
  Bun.argv.slice(2, 4),
)

const started = Deferred.makeUnsafe<void>()

const crash = Stream.fromEffect(Effect.sync(() => process.kill(process.pid, 'SIGKILL'))).pipe(
  Stream.drain,
)

const mode = Bun.argv[4] === 'code-mode' ? 'code-mode' : 'direct'

const direct = [
  () =>
    Stream.make(toolCall('write-marker', 'started')).pipe(
      Stream.concat(
        Stream.fromEffect(
          Deferred.await(started).pipe(Effect.as(toolCall('write-marker', 'waiting'))),
        ),
      ),
      Stream.concat(crash),
    ),
]

const codeMode = [
  () =>
    Stream.make(
      toolCall('exec', 'cell', {
        code: '// @exec: {"yield_time_ms":0}\nawait tools.checkpoint({})\nawait tools["write-marker"]({})',
      }),
      responseEnded('ToolUse'),
    ),
  () => Stream.fromEffect(Deferred.await(started)).pipe(Stream.drain, Stream.concat(crash)),
]

const provider = scriptedProvider(mode === 'code-mode' ? codeMode : direct)

const tools = [
  testTool('checkpoint', {
    lockMode: 'none',
    run: () => Effect.succeed('recorded before crash'),
  }),
  testTool('write-marker', {
    lockMode: 'exclusive',
    run: () =>
      writeMarker(marker).pipe(Effect.andThen(signal(started)), Effect.andThen(Effect.never)),
  }),
]

await Effect.runPromise(
  Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'write a marker', 'Interrupt')

    yield* loop.run(thread)
  }).pipe(Effect.provide(loopLayer(provider.layer, tools, database, undefined, undefined, mode))),
)

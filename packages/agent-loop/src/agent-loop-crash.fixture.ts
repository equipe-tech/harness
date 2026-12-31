import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  submitAndRead,
  testTool,
  toolCall,
  writeMarker,
} from './agent-loop.fixture.ts'

const [database, marker] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
  Bun.argv.slice(2, 4),
)

const started = Deferred.makeUnsafe<void>()

const crash = Stream.fromEffect(Effect.sync(() => process.kill(process.pid, 'SIGKILL'))).pipe(
  Stream.drain,
)

const provider = scriptedProvider([
  () =>
    Stream.make(
      toolCall('exec', 'cell', {
        code: '// @exec: {"yield_time_ms":0}\nawait tools.read({path:"before.txt"})\nawait tools["write-marker"]({})',
      }),
      responseEnded('ToolUse'),
    ),
  () => Stream.fromEffect(Deferred.await(started)).pipe(Stream.drain, Stream.concat(crash)),
])

const tools = [
  testTool('read', {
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
  submitAndRead('write a marker').pipe(Effect.provide(loopLayer(provider.layer, tools, database))),
)

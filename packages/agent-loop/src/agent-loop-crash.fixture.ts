import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  loopLayer,
  scriptedProvider,
  signal,
  thread,
  testToolDefinition,
  toolCall,
  writeMarker,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'

const [database, marker] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
  Bun.argv.slice(2),
)

const started = Deferred.makeUnsafe<void>()

const provider = scriptedProvider([
  () =>
    Stream.make(toolCall('write-marker', 'started')).pipe(
      Stream.concat(
        Stream.fromEffect(
          Deferred.await(started).pipe(Effect.as(toolCall('write-marker', 'waiting'))),
        ),
      ),
      Stream.concat(
        Stream.fromEffect(Effect.sync(() => process.stdout.write('!'))).pipe(Stream.drain),
      ),
      Stream.concat(Stream.never),
    ),
])

const tools = [
  {
    ...testToolDefinition('write-marker'),
    parallel: false,
    run: () =>
      writeMarker(marker).pipe(
        Effect.andThen(signal(started)),
        Effect.andThen(Effect.promise(() => Bun.stdin.stream().getReader().read())),
        Effect.andThen(Effect.never),
      ),
  },
]

await Effect.runPromise(
  Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'write a marker', 'Interrupt')

    yield* loop.run(thread)
  }).pipe(Effect.provide(loopLayer(provider.layer, tools, database))),
)

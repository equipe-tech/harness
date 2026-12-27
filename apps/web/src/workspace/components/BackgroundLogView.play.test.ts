import { test } from 'bun:test'

import type { CommandLog } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema, Stream } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { BackgroundWatch } from '../services/WorkspaceClient.ts'
import { BackgroundLogView } from './BackgroundLogView.ts'

const Command = Html.component({
  name: 'CommandPlay',
  model: Schema.Struct({ active: Schema.Boolean }),
  message: Schema.Literals(['Exited']),
}).make({
  init: () => ({ active: true }),
  update: ($) => $.evolve({ active: false }),
  view: (h, { active }) =>
    h.main.children(
      h.button.on('click', 'Exited').children('Exit'),
      BackgroundLogView(h, {
        key: 'log',
        props: { id: ThreadId.make('build'), commandId: 7, active, now: 200_000 },
      }),
    ),
})

const output = HtmlLocator.role('region', { name: 'Command output' })
const filter = HtmlLocator.role('searchbox', { name: 'Filter log lines' })
const exit = HtmlLocator.role('button', { name: 'Exit' })

const open = HtmlPlay.make(Command, {})

const watched = (
  log: CommandLog,
  check: (play: Effect.Success<typeof open>) => Effect.Effect<void, unknown>,
) =>
  Effect.gen(function* () {
    yield* check(yield* open)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestHost.layer(),
        Layer.succeed(BackgroundWatch, {
          commands: () => Stream.never,
          log: () => Stream.make(log).pipe(Stream.concat(Stream.never)),
        }),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('shows the command of a silent process and says when it finished without output', () =>
  watched({ command: 'bun test | tail -40', output: '', truncated: false }, (play) =>
    Effect.gen(function* () {
      yield* play.expect(Locator.text('$ bun test | tail -40')).toExist()

      yield* play.expect(output).toHaveText('No output yet')

      yield* play.expect(filter).toBeAbsent()

      yield* play.click(exit)

      yield* play.expect(output).toHaveText('Finished without output')
    }),
  ))

test('names a timeout and how long a running command has been quiet', () =>
  watched(
    {
      output: 'Building',
      truncated: false,
      diagnostic: 'Timed out after 600 seconds.',
      lastOutputAt: 80_000,
    },
    (play) =>
      Effect.gen(function* () {
        const quiet = Locator.text('Last output 2m ago')

        yield* play.expect(Locator.text('Timed out after 600 seconds.')).toExist()

        yield* play.expect(quiet).toExist()

        yield* play.expect(filter).toExist()

        yield* play.click(exit)

        yield* play.expect(quiet).toBeAbsent()
      }),
  ))

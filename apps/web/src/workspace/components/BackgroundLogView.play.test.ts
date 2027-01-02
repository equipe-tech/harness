import { test } from 'bun:test'

import type { CommandLog } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { interruptibleWatch } from '../../workspace-rpc.test-utils.ts'
import { BackgroundWatch } from '../services/BackgroundWatch.ts'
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
const quiet = Locator.text('Last output 2m ago')

const open = HtmlPlay.make(Command, {})

const watched = (
  check: (
    play: Effect.Success<typeof open>,
    received: (log: CommandLog | null) => Effect.Effect<void, unknown, TestHost.TestHost>,
  ) => Effect.Effect<void, unknown, TestHost.TestHost>,
) =>
  Effect.gen(function* () {
    const logs = yield* Queue.unbounded<CommandLog | null>()

    const play = yield* open.pipe(
      Effect.provideService(BackgroundWatch, {
        commands: () => Stream.never,
        running: () => Stream.never,
        log: () => interruptibleWatch(logs),
      }),
    )

    yield* check(play, (log) => Queue.offer(logs, log).pipe(Effect.andThen(TestHost.settle)))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('shows the command of a silent process and waits for the final log to call it empty', () =>
  watched((play, received) =>
    Effect.gen(function* () {
      const silent = { command: 'bun test | tail -40', output: '', truncated: false }

      yield* received(silent)

      yield* play.expect(Locator.text('$ bun test | tail -40')).toExist()

      yield* play.expect(output).toHaveText('No output yet')

      yield* play.expect(filter).toBeAbsent()

      yield* play.click(exit)

      yield* play.expect(output).toHaveText('No output yet')

      yield* received({ ...silent, finished: true })

      yield* play.expect(output).toHaveText('Finished without output')
    }),
  ))

const building: CommandLog = {
  output: 'Building',
  truncated: false,
  diagnostic: 'Timed out after 600 seconds.',
  lastOutputAt: 80_000,
}

test('names a timeout and how long a running command has been quiet', () =>
  watched((play, received) =>
    Effect.gen(function* () {
      yield* received(building)

      yield* play.expect(Locator.text('Timed out after 600 seconds.')).toExist()

      yield* play.expect(quiet).toExist()

      yield* play.expect(filter).toExist()

      yield* play.click(exit)

      yield* play.expect(quiet).toBeAbsent()
    }),
  ))

test('stops counting the quiet time when the log updates are interrupted', () =>
  watched((play, received) =>
    Effect.gen(function* () {
      yield* received(building)

      yield* play.expect(quiet).toExist()

      yield* received(null)

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      yield* play.expect(output).toHaveText('Building')

      yield* play.expect(quiet).toBeAbsent()
    }),
  ))

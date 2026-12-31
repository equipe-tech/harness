import { test } from 'bun:test'

import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { WorkingLine } from './WorkingLine.ts'

const reading = { mark: 'Read', activity: 'Reading files' } as const
const running = { mark: 'Command', activity: 'Running a command' } as const
const thinking = { mark: 'Thinking', activity: 'Thinking' } as const
const writing = { mark: 'Writing', activity: 'Writing' } as const

const text = Locator.className('working-text')

type Current = typeof reading | typeof running | typeof thinking | typeof writing

const line = (current: Current, retryAt: number | null = null) => ({
  ...current,
  retryAt,
  startedAt: null,
})

const opened = (props: ReturnType<typeof line>) =>
  Effect.map(HtmlPlay.make(WorkingLine, props), (play) => ({
    shows: (activity: string) => play.expect(text).toHaveText(activity),
    change: (next: ReturnType<typeof line>) =>
      Effect.sync(() => play.root.setProps(next)).pipe(Effect.andThen(TestHost.settle)),
  }))

const after = (milliseconds: number) =>
  TestClock.adjust(milliseconds).pipe(Effect.andThen(TestHost.settle))

test('counts a second pause from its own start', () =>
  Effect.gen(function* () {
    const { shows, change } = yield* opened(line(reading))

    yield* after(200)

    yield* change(line(thinking))

    yield* after(400)

    yield* change(line(running))

    yield* after(400)

    yield* shows('Running a command')

    yield* after(50)

    yield* change(line(thinking))

    yield* after(150)

    yield* shows('Running a command')

    yield* after(850)

    yield* shows('Thinking')
  }).pipe(Effect.scoped, Effect.provide([TestHost.layer(), TestClock.layer()]), Effect.runPromise))

test('shows the current activity at once when a retry wait ends', () =>
  Effect.gen(function* () {
    const { shows, change } = yield* opened(line(reading))

    yield* change(line(thinking, 1500))

    yield* shows('Waiting to retry')

    yield* after(1400)

    yield* change(line(writing))

    yield* shows('Writing')
  }).pipe(Effect.scoped, Effect.provide([TestHost.layer(), TestClock.layer()]), Effect.runPromise))

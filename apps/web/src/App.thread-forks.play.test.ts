import { expect, test } from 'bun:test'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { otherThread, parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'

const message = (
  sequence: number,
  role: 'User' | 'Assistant',
  text: string,
): ThreadDetail['timeline'][number] => ({
  _tag: 'Message',
  sequence,
  role,
  text,
  sentAt: null,
  ...(role === 'Assistant' && { final: true as const, forkable: true as const }),
})

const source: ThreadDetail = {
  ...parentThread,
  sequence: 5,
  timeline: [
    message(1, 'User', 'Audit the rounding.'),
    message(2, 'Assistant', 'Totals round half to even.'),
    message(3, 'User', 'And the tax?'),
    message(4, 'Assistant', 'Tax rounds up.'),
    message(5, 'User', 'Check the rest.'),
  ],
}

const main = HtmlLocator.role('main')
const forkButtons = HtmlLocator.role('button', { name: 'Fork from this response' })
const firstReply = Locator.inside(Locator.attr('data-entry', '2'), forkButtons)
const inheritedRegion = HtmlLocator.role('region', { name: 'Inherited conversation' })

const otherRow = Locator.and(
  HtmlLocator.role('button', { name: /^Import customers/u }),
  Locator.attr('data-status', 'Idle'),
)

const shown = (title: string) => HtmlLocator.role('heading', { name: title })

const opened = (
  threads: ReadonlyArray<ThreadDetail>,
  answers?: Parameters<typeof sideChatServer>[1],
  selected: ThreadId = parentId,
) =>
  Effect.gen(function* () {
    const server = yield* sideChatServer(threads, answers)
    const play = yield* HtmlPlay.make(server.app(KeyValueStore.layerMemory), { selected })

    const forks = () =>
      server.received.flatMap((entry) => (entry._tag === 'Fork' ? [entry.request] : []))

    return { ...server, play, forks }
  })

test('forks the chosen reply once while it is pending and opens the fork with its origin', () =>
  run(
    Effect.gen(function* () {
      const answered = yield* Deferred.make<void>()

      const { play, forks } = yield* opened([source], {
        forks: () => Deferred.await(answered),
        lists: Deferred.await(answered),
        inherited: [{ thread: parentId, forked: true, timeline: source.timeline.slice(0, 2) }],
      })

      yield* play.expect(forkButtons).toHaveCount(2)

      yield* play.click(firstReply)

      yield* play.expect(Locator.and(forkButtons, Locator.attr('disabled'))).toHaveCount(2)

      expect(forks()).toMatchObject([
        {
          thread: parentId,
          title: 'Audit money rounding fork',
          response: { thread: parentId, sequence: 2 },
        },
      ])

      yield* Deferred.succeed(answered, undefined)

      yield* play.expect(Locator.inside(main, shown('Audit money rounding fork'))).toExist()

      yield* play.expect(inheritedRegion).toHaveText(/Totals round half to even/u)

      yield* play.expect(inheritedRegion).toHaveText(/Forked from.*Audit money rounding/u)

      yield* play.click(Locator.inside(inheritedRegion, forkButtons))

      yield* play.expect(Locator.inside(main, shown('Audit money rounding fork fork'))).toExist()

      expect(forks().at(-1)).toMatchObject({
        thread: forks()[0]?.id,
        response: { thread: parentId, sequence: 2 },
      })

      expect(forks()).toHaveLength(2)
    }),
  ))

test('a fork without a reply is retried with the same ID, by itself and by the user', () =>
  run(
    Effect.gen(function* () {
      const { play, forks } = yield* opened([source], {
        lists: Effect.never,
        forks: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      })

      yield* play.click(firstReply)

      yield* TestClock.adjust('1 second')

      yield* play.expect(main).toHaveText(/Could not fork this response. Try again./u)

      expect(forks()).toHaveLength(3)

      yield* play.click(firstReply)

      yield* TestClock.adjust('1 second')

      expect(forks()).toHaveLength(6)
      expect(new Set(forks().map(({ id }) => id)).size).toBe(1)
    }),
  ))

test('a fork that arrives after the user left stays in the sidebar', () =>
  run(
    Effect.gen(function* () {
      const listed = yield* Deferred.make<void>()

      const { play } = yield* opened([source, otherThread], { lists: Deferred.await(listed) })

      yield* play.click(firstReply)

      yield* play.click(otherRow)

      yield* play.expect(Locator.inside(main, shown('Import customers'))).toExist()

      yield* Deferred.succeed(listed, undefined)

      yield* play.expect(Locator.text('Audit money rounding fork')).toExist()

      yield* play.expect(Locator.inside(main, shown('Import customers'))).toExist()
    }),
  ))

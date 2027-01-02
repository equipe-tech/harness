import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { morningCheck, savedId, schedulesApp, threadId } from './App.schedules.fixture.ts'
import { button } from './button-locator.fixture.ts'

const shown = (text: string) => Locator.text(new RegExp(text, 'u'))
const messageField = HtmlLocator.role('textbox', { name: 'Message' })

const openList = ({ app }: ReturnType<typeof schedulesApp>) =>
  Effect.gen(function* () {
    const page = yield* HtmlPlay.make(app, { selected: threadId })

    yield* page.click(button(/^Next /u))

    return page
  })

test('the thread shows the next message, and its list pauses, sends and deletes it', async () => {
  const server = schedulesApp([morningCheck])

  await Effect.gen(function* () {
    const page = yield* openList(server)

    yield* page.expect(shown('Weekdays at 09:00')).toExist()

    yield* page.click(HtmlLocator.role('switch', { name: 'Active' }))

    yield* page.expect(shown('Paused')).toExist()

    yield* page.click(button('Send now'))

    yield* page.expect(shown('Waiting for the run to end')).toExist()

    yield* page.click(button('Delete'))

    yield* page.click(button('Delete'))

    yield* page.expect(shown('No scheduled messages.')).toExist()
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('20 seconds'),
    Effect.runPromise,
  )

  expect(server.sent).toMatchObject([
    { id: savedId, change: { _tag: 'SetEnabled', enabled: false } },
    { id: savedId, change: { _tag: 'SendNow' } },
    { id: savedId, change: { _tag: 'Remove' } },
  ])
})

test('editing only the text leaves the schedule alone', async () => {
  const server = schedulesApp([morningCheck])

  await Effect.gen(function* () {
    const page = yield* openList(server)

    yield* page.click(button('Edit'))

    yield* page.type(messageField, 'List the failed checks.')

    yield* page.click(button('Save'))

    yield* page.expect(messageField).toHaveCount(0)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('20 seconds'),
    Effect.runPromise,
  )

  expect(server.sent).toEqual([
    {
      id: savedId,
      change: { _tag: 'Edit', content: { text: 'List the failed checks.', mentions: [] } },
    },
  ])
})

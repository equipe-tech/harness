import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { AppMessage, initialModel } from '../../app-state.ts'
import { defaultPreferences } from '../../settings/preferences.ts'
import { bulkThreadActions } from './BulkThreads.ts'

const items = Array.from({ length: 120 }, (_, index) => ({
  id: ThreadId.make(`result-${index + 1}`),
  title: `Result ${index + 1}`,
  blocked: null,
  readSequence: 7,
}))

const Report = Html.component({
  name: 'BulkThreadsScene',
  props: Schema.Struct({ page: Schema.Natural }),
  model: Schema.Struct({}),
  message: AppMessage,
  events: AppMessage,
}).make({
  init: () => ({}),
  update: ($, message) => $.emit(message),
  view: (h) =>
    bulkThreadActions(
      h,
      {
        ...initialModel(defaultPreferences, null, {}),
        bulkThreadSequence: 4,
        bulkThreads: {
          plan: { action: 'MarkRead', selection: null, items },
          phase: 'Results',
          page: h.props.page,
          results: items.map(({ id }) => ({
            id,
            request: 4,
            pending: id !== 'result-120',
            error: null,
          })),
        },
      },
      { preview: false, threads: [] },
    ),
})

test('mounts one page of a large batch and reports the outcome of every thread across pages', () => {
  const rows = Locator.inside(Locator.className('bulk-thread-items'), Locator.tag('li'))
  const next = HtmlLocator.role('button', { name: 'Next' })
  const previous = HtmlLocator.role('button', { name: 'Previous' })
  const view = HtmlScene.start(Report, { page: 0 })
  const shown = () => view.all(rows).map(Locator.textOf)

  expect(shown()).toHaveLength(50)
  expect(shown()[0]).toBe('Result 1Pending')

  view
    .expect(Locator.text('1-50 of 120'))
    .toExist()
    .expect(HtmlLocator.role('status'))
    .toHaveText('Mark read: 1 succeeded, 0 failed, 0 skipped, 119 pending')
    .expect(previous)
    .toBeDisabled()
    .click(next)
    .emitted(AppMessage.PagedBulkThreads({ request: 4, page: 1 }))
    .props({ page: 2 })
    .expect(Locator.text('101-120 of 120'))
    .toExist()
    .expect(next)
    .toBeDisabled()

  expect(shown()).toHaveLength(20)
  expect(shown()[19]).toBe('Result 120Succeeded')

  view.click(previous).emitted(AppMessage.PagedBulkThreads({ request: 4, page: 1 }))
})

import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { AppMessage } from '../../app-state.ts'
import type { BulkRun } from '../bulk-threads.ts'
import { bulkRunFailures } from './BulkThreads.ts'

const items = Array.from({ length: 120 }, (_, index) => ({
  id: ThreadId.make(`result-${index + 1}`),
  title: `Result ${index + 1}`,
  request: 4,
  pending: false,
  error: index < 118 ? ('Unavailable' as const) : null,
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
  view: (h) => {
    const run: BulkRun = {
      request: 4,
      action: 'MarkRead',
      items,
      reopens: null,
      page: h.props.page,
    }

    return h.div.children(...bulkRunFailures(h, { reports: [run], index: 0, run }))
  },
})

test('mounts one page of a large batch and lists only the threads that failed', () => {
  const rows = Locator.inside(Locator.className('bulk-thread-items'), Locator.tag('li'))
  const next = HtmlLocator.role('button', { name: 'Next' })
  const previous = HtmlLocator.role('button', { name: 'Previous' })
  const view = HtmlScene.start(Report, { page: 0 })
  const shown = () => view.all(rows).map(Locator.textOf)

  expect(shown()).toHaveLength(50)
  expect(shown()[0]).toBe('Result 1Could not change this thread. Try again.')

  view
    .expect(Locator.text('1-50 of 118'))
    .toExist()
    .expect(HtmlLocator.role('alert'))
    .toHaveText('118 threads not marked read')
    .expect(previous)
    .toBeDisabled()
    .click(next)
    .emitted(AppMessage.PagedBulkThreads({ request: 4, page: 1 }))
    .props({ page: 2 })
    .expect(Locator.text('101-118 of 118'))
    .toExist()
    .expect(next)
    .toBeDisabled()

  expect(shown()).toHaveLength(18)

  view.click(previous).emitted(AppMessage.PagedBulkThreads({ request: 4, page: 1 }))
})

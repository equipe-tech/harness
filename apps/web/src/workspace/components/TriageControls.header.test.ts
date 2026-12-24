import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./TriageControls.header.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox', 'pull-request'],
})

test('keeps metrics, options and workers on the title row of a phone while triaging', async () => {
  const page = await openPage({ width: 390, height: 844 })

  expect(await waitFor(page, "document.querySelector('.triage') !== null")).toBe(true)

  const layout = await page.evaluate(`(() => {
    const box = (name) => document.querySelector('.sheet-header ' + name).getBoundingClientRect()
    const titled = ['h1', '.metrics', '.thread-options', '.toggle-workers']
    const { top, right } = box('.triage')

    return {
      titled: titled.map((name) => box(name).bottom <= box('.title-pull-request').top),
      below: top >= box('.title-pull-request').bottom && top >= box('.title-where').bottom,
      inside: right <= innerWidth,
    }
  })()`)

  expect(layout).toEqual({ titled: [true, true, true, true], below: true, inside: true })
})

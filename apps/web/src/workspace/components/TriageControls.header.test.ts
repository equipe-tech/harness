import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./TriageControls.header.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox', 'pull-request'],
})

test('keeps the pull request, context, options and workers on the title row of a phone while triaging', async () => {
  const page = await openPage({ width: 390, height: 844 })

  expect(await waitFor(page, "document.querySelector('.triage') !== null")).toBe(true)

  const layout = await page.evaluate(`(() => {
    const box = (name) => document.querySelector('.sheet-header ' + name).getBoundingClientRect()
    const titled = ['h1', '.title-pull-request', '.thread-usage', '.thread-options', '.toggle-workers']
    const { top, right } = box('.triage')

    return {
      titled: titled.map((name) => box(name).bottom <= top),
      inside: right <= innerWidth,
    }
  })()`)

  expect(layout).toEqual({ titled: [true, true, true, true, true], inside: true })
})

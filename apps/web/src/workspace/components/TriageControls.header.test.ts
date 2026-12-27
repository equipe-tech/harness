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
    const middle = (name) => box(name).top + box(name).height / 2

    return {
      titled: titled.map((name) => Math.abs(middle(name) - middle('h1')) <= 1 && box(name).bottom <= top),
      inside: right <= innerWidth,
    }
  })()`)

  expect(layout).toEqual({ titled: [true, true, true, true, true], inside: true })
})

test('keeps an open usage popover and its backdrop out of the window drag region', async () => {
  const page = await openPage({ width: 1024, height: 768 })

  expect(await waitFor(page, "document.querySelector('.usage-trigger') !== null")).toBe(true)

  await page.click('.usage-trigger')

  expect(await waitFor(page, "document.querySelector('.usage-portal:popover-open') !== null")).toBe(
    true,
  )

  const regions = await page.evaluate(`(() => {
    const region = (name, pseudo) =>
      getComputedStyle(document.querySelector(name), pseudo).appRegion

    return {
      header: region('.sheet-header'),
      popup: region('.usage-details'),
      backdrop: region('.usage-portal', '::backdrop'),
    }
  })()`)

  expect(regions).toEqual({ header: 'drag', popup: 'no-drag', backdrop: 'no-drag' })
})

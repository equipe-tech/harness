import { expect, test } from 'bloodwright-core/runner'

import { fixturePage } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./TriageControls.header.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox', 'pull-request'],
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('keeps the pull request, context, options and workers on the title row of a phone while triaging', async ({
    page,
  }) => {
    await open(page)

    await expect(page.locator('.triage')).toHaveCount(1)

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
})

test.describe('in a window', () => {
  test.use({ viewport: { width: 1024, height: 768 } })

  test('keeps an open usage popover and its backdrop out of the window drag region', async ({
    page,
  }) => {
    await open(page)

    await page.locator('.usage-trigger').click()

    await expect(page.locator('.usage-portal:popover-open')).toHaveCount(1)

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
})

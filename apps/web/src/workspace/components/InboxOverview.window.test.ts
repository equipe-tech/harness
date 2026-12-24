import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./InboxOverview.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox'],
  extraCss: '.inbox-sheet { height: 100vh; }',
})

const list = "document.querySelector('.inbox-overview')"
const row = (index: number) => `document.querySelector('[data-inbox-thread="entry-${index}"]')`
const rows = "document.querySelectorAll('.inbox-row').length"

const surfaces = [
  { name: 'a wide sheet', width: 1200, height: 40, extent: 9776 },
  { name: 'a phone', width: 360, height: 52, extent: 12_656 },
] as const

for (const { name, width, height, extent } of surfaces) {
  test(`bounds 240 Inbox rows on ${name} and keeps the focused row and its neighbor reachable`, async () => {
    const page = await openPage({
      width,
      height: 640,
      head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
    })

    expect(await waitFor(page, `${rows} < 80 && ${list}.scrollHeight === ${extent}`)).toBe(true)

    expect(await page.evaluate(`${row(0)}.offsetHeight`)).toBe(height)

    await page.evaluate(`${list}.scrollTop = ${list}.scrollHeight / 2`)

    expect(await waitFor(page, `!!${row(121)}`)).toBe(true)

    expect(
      await page.evaluate(
        `[${row(121)}.closest('li').ariaPosInSet, ${row(121)}.closest('li').ariaSetSize]`,
      ),
    ).toEqual(['2', '60'])

    await page.evaluate(`${row(121)}.focus({ preventScroll: true })`)

    await page.evaluate(`${list}.scrollTop = ${list}.scrollHeight`)

    expect(
      await waitFor(page, `${row(230)}?.getBoundingClientRect().bottom <= 640 && !${row(140)}`),
    ).toBe(true)

    expect(await page.evaluate(`${list}.scrollHeight`)).toBe(extent)

    expect(await page.evaluate(rows)).toBeLessThan(80)

    expect(await page.evaluate(`document.activeElement === ${row(121)}`)).toBe(true)

    await page.press('Tab')

    expect(await waitFor(page, `document.activeElement === ${row(122)} && !!${row(123)}`)).toBe(
      true,
    )

    await page.press('Enter')

    expect(await waitFor(page, 'document.querySelector(\'[data-picked="entry-122"]\')')).toBe(true)
  })
}

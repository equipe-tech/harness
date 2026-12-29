import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./InboxOverview.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox'],
  extraCss: '.inbox-sheet { height: 100vh; }',
})

const list = "document.querySelector('.inbox-overview')"
const row = (index: number) => `document.querySelector('[data-inbox-thread="entry-${index}"]')`
const rows = "document.querySelectorAll('.inbox-row').length"

const surfaces = [
  { name: 'a wide sheet', width: 1200, height: 40, extent: 9776 },
  { name: 'a phone', width: 360, height: 52, extent: 12_656 },
]

for (const { name, width, height, extent } of surfaces) {
  test.describe(`on ${name}`, () => {
    test.use({ viewport: { width, height: 640 } })

    test(`bounds 240 Inbox rows on ${name} and keeps the focused row and its neighbor reachable`, async ({
      page,
    }) => {
      await open(page, {
        head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
      })

      await until(page, `${rows} < 80 && ${list}.scrollHeight === ${extent}`)

      expect(await page.evaluate(`${row(0)}.offsetHeight`)).toBe(height)

      await page.evaluate(`${list}.scrollTop = ${list}.scrollHeight / 2`)

      await until(page, `!!${row(121)}`)

      expect(
        await page.evaluate(
          `[${row(121)}.closest('li').ariaPosInSet, ${row(121)}.closest('li').ariaSetSize]`,
        ),
      ).toEqual(['2', '60'])

      await page.evaluate(`${row(121)}.focus({ preventScroll: true })`)

      await page.evaluate(`${list}.scrollTop = ${list}.scrollHeight`)

      await until(page, `${row(230)}?.getBoundingClientRect().bottom <= 640 && !${row(140)}`)

      expect(await page.evaluate(`${list}.scrollHeight`)).toBe(extent)

      expect(await page.evaluate(`${rows} < 80`)).toBe(true)

      expect(await page.evaluate(`document.activeElement === ${row(121)}`)).toBe(true)

      await page.keyboard.press('Tab')

      await until(page, `document.activeElement === ${row(122)} && !!${row(123)}`)

      await page.keyboard.press('Enter')

      await until(page, 'document.querySelector(\'[data-picked="entry-122"]\')')
    })
  })
}

import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage } from './bloodwright.test-utils.ts'

const openFixture = fixturePage(import.meta.resolve('./App.drop.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const layout = `JSON.stringify([...document.querySelectorAll('.shell *')].map((node) => {
  const { x, y, width, height } = node.getBoundingClientRect()

  return [node.getAttribute('class'), x, y, width, height]
}))`

const surfaces = `['.composer', '.composer-raised'].map((name) => {
  const { backgroundColor, boxShadow } = getComputedStyle(document.querySelector(name))

  return [backgroundColor, boxShadow]
})`

const alphas = `['.composer', '.composer-raised'].map((name) => {
  const context = document.createElement('canvas').getContext('2d')

  context.fillStyle = getComputedStyle(document.querySelector(name)).backgroundColor
  context.fillRect(0, 0, 1, 1)

  return context.getImageData(0, 0, 1, 1).data[3]
})`

const settled = `(async () => {
  const height = () => document.querySelector('.timeline-content').getBoundingClientRect().height
  let last = height()
  for (let same = 0; same < 20;) {
    await new Promise((resolve) => requestAnimationFrame(resolve))
    const next = height()
    same = next === last ? same + 1 : 0
    last = next
  }
})()`

const glass = (on: boolean) => `document.documentElement.toggleAttribute('data-glass', ${on})`

const open = async (page: Page) => {
  await openFixture(page)

  await page.locator('.message-field').waitFor()

  await page.evaluate(settled)
}

test.use({ viewport: { width: 1280, height: 800 } })

test('glass keeps the composer solid and moves nothing in a thread or in Settings', async ({
  page,
}) => {
  await open(page)

  await page.evaluate(glass(false))

  const solid = await page.evaluate(surfaces)

  const thread = await page.evaluate(layout)

  await page.evaluate(glass(true))

  expect(await page.evaluate(surfaces)).toEqual(solid)

  expect(await page.evaluate(alphas)).toEqual([255, 255])

  expect(await page.evaluate(layout)).toBe(thread)

  await page.locator('.sidebar-footer [aria-label="Settings"]').click()

  await page.locator('.settings-header').waitFor()

  const settings = await page.evaluate(layout)

  await page.evaluate(glass(false))

  expect(await page.evaluate(layout)).toBe(settings)
})

test('focusing the message field draws no border around it', async ({ page }) => {
  await open(page)

  await page.evaluate('document.activeElement.blur()')

  const resting = await page.evaluate(surfaces)

  await page.evaluate("document.querySelector('.message-field').focus()")

  expect(await page.evaluate("document.activeElement.matches(':focus-visible')")).toBe(true)

  expect(await page.evaluate(surfaces)).toEqual(resting)
})

test('picking a composer style in Settings restyles the open thread without a reload', async ({
  page,
}) => {
  await open(page)

  const inset = `(() => {
    const [field, context] = ['.composer-raised', '.composer-context'].map((name) =>
      document.querySelector(name).getBoundingClientRect(),
    )

    return [context.left - field.left, field.right - context.right]
  })()`

  expect(await page.evaluate(inset)).toEqual([0, 0])

  await page.locator('.sidebar-footer [aria-label="Settings"]').click()

  const option = page
    .locator('[aria-label="Composer style"] [role=radio]')
    .filter({ hasText: /^Soft$/ })

  await option.click()

  await expect(option).toHaveAttribute('aria-checked', 'true')

  await page
    .locator('button')
    .filter({ hasText: /^Settings$/ })
    .first()
    .click()

  await page.locator('.message-field').waitFor()

  expect(await page.evaluate(inset)).toEqual([16, 16])
})

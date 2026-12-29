import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.drop.fixture.ts'), {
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

const glass = (on: boolean) => `document.documentElement.toggleAttribute('data-glass', ${on})`

test('glass keeps the composer solid and moves nothing in a thread or in Settings', async () => {
  const page = await openPage({ width: 1280, height: 800 })

  expect(await waitFor(page, "document.querySelector('message-field') !== null", 30_000)).toBe(true)

  await page.evaluate(glass(false))

  const solid = await page.evaluate(surfaces)

  const thread = await page.evaluate(layout)

  await page.evaluate(glass(true))

  expect(await page.evaluate(surfaces)).toEqual(solid)

  expect(await page.evaluate(alphas)).toEqual([255, 255])

  expect(await page.evaluate(layout)).toBe(thread)

  await page.evaluate(`document.querySelector('.sidebar-footer [aria-label="Settings"]').click()`)

  expect(await waitFor(page, "document.querySelector('.settings-header') !== null")).toBe(true)

  const settings = await page.evaluate(layout)

  await page.evaluate(glass(false))

  expect(await page.evaluate(layout)).toBe(settings)
})

test('focusing the message field draws no border around it', async () => {
  const page = await openPage({ width: 1280, height: 800 })

  expect(await waitFor(page, "document.querySelector('message-field') !== null", 30_000)).toBe(true)

  await page.evaluate('document.activeElement.blur()')

  const resting = await page.evaluate(surfaces)

  await page.evaluate("document.querySelector('.message-field').focus()")

  expect(await page.evaluate("document.activeElement.matches(':focus-visible')")).toBe(true)

  expect(await page.evaluate(surfaces)).toEqual(resting)
})

test('picking a composer style in Settings restyles the open thread without a reload', async () => {
  const page = await openPage({ width: 1280, height: 800 })

  expect(await waitFor(page, "document.querySelector('message-field') !== null", 30_000)).toBe(true)

  const inset = `(() => {
    const [field, context] = ['.composer-raised', '.composer-context'].map((name) =>
      document.querySelector(name).getBoundingClientRect(),
    )

    return [context.left - field.left, field.right - context.right]
  })()`

  expect(await page.evaluate(inset)).toEqual([0, 0])

  await page.evaluate(`document.querySelector('.sidebar-footer [aria-label="Settings"]').click()`)

  const chat = `[...document.querySelectorAll('.settings-item')]
    .find(({ textContent }) => textContent === 'Chat')`

  expect(await waitFor(page, `${chat} !== undefined`)).toBe(true)

  await page.evaluate(`${chat}.click()`)

  const option = `[...document.querySelectorAll('[aria-label="Composer style"] [role=radio]')]
    .find(({ textContent }) => textContent === 'Soft')`

  expect(await waitFor(page, `${option} !== undefined`)).toBe(true)

  await page.evaluate(`${option}.click()`)

  expect(await waitFor(page, `${option}.getAttribute('aria-checked') === 'true'`)).toBe(true)

  await page.evaluate(`[...document.querySelectorAll('button')]
    .find(({ textContent }) => textContent === 'Settings').click()`)

  expect(await waitFor(page, "document.querySelector('message-field') !== null")).toBe(true)

  expect(await page.evaluate(inset)).toEqual([16, 16])
})

test.each(['default', 'wide'])(
  'the conversation scrolls under the composer to the bottom of the window in %s width',
  async (width) => {
    const page = await openPage({ width: 1280, height: 800 })

    expect(
      await waitFor(page, "document.querySelector('.sheet > .timeline') !== null", 30_000),
    ).toBe(true)

    expect(
      await waitFor(
        page,
        "parseFloat(document.querySelector('.sheet').style.getPropertyValue('--composer-cover')) > 24",
        30_000,
      ),
    ).toBe(true)

    const mask = await page.evaluate<string>(`(() => {
      document.querySelector('.shell').dataset.chatWidth = '${width}'

      return getComputedStyle(document.querySelector('.sheet > .timeline')).maskImage
    })()`)

    expect(mask).toEndWith('rgba(0, 0, 0, 0) 100%)')
  },
)

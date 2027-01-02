import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./ComposerRow.wrap.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test.use({ viewport: { width: 480, height: 600 } })

const layout = (page: Page) =>
  page.evaluate<Record<string, boolean>>(`(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))

    const box = (name) => document.querySelector(name).getBoundingClientRect()
    const [row, field, add, send] = ['.composer-row', '.message-field', '.add-attachment', '.send'].map(box)

    return {
      fullWidth: field.width > row.width - 16,
      buttonsBelow: add.top >= field.bottom && send.top >= field.bottom,
      buttonsAligned: add.top === send.top,
    }
  })()`)

const inline = { fullWidth: false, buttonsBelow: false, buttonsAligned: true }
const wrapped = { fullWidth: true, buttonsBelow: true, buttonsAligned: true }

test('gives wrapped text the full row and moves the buttons below it', async ({ page }) => {
  await open(page)

  const type = async (text: string) => {
    await page.locator('.message-field').fill(text)

    return await layout(page)
  }

  expect(await type('Short reply')).toEqual(inline)

  expect(await type('A reply that needs more than one line '.repeat(4))).toEqual(wrapped)

  expect(await type('Short again')).toEqual(inline)

  expect(await type('')).toEqual(inline)
})

test('lays out an unchanged draft again when the row or its buttons change width', async ({
  page,
}) => {
  await open(page)

  await page.locator('.message-field').fill('A reply of medium length here')

  expect(await layout(page)).toEqual(inline)

  const resize = async (selector: string, width: string) => {
    await page.evaluate(`document.querySelector('${selector}').style.width = '${width}'`)

    return await layout(page)
  }

  expect(await resize('.composer', '240px')).toEqual(wrapped)

  expect(await resize('.composer', '')).toEqual(inline)

  expect((await resize('.composer-actions', '300px'))['fullWidth']).toBe(true)

  expect(await resize('.composer-actions', '')).toEqual(inline)
})

test('reaches the attachment control after the draft and before Send', async ({ page }) => {
  await open(page, { body: '<body data-images>' })

  await page.locator('.message-field').press('Tab')

  expect(await page.evaluate('document.activeElement.ariaLabel')).toBe('Add attachment')

  await page.keyboard.press('Tab')

  expect(await page.evaluate("document.activeElement.matches('.send')")).toBe(true)
})

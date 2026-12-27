import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ComposerRow.wrap.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const layout = `(() => {
  const box = (name) => document.querySelector(name).getBoundingClientRect()
  const [row, field, add, send] = ['.composer-row', '.message-field', '.add-attachment', '.send'].map(box)

  return {
    fullWidth: field.width > row.width - 16,
    buttonsBelow: add.top >= field.bottom && send.top >= field.bottom,
    buttonsAligned: add.top === send.top,
  }
})()`

const inline = { fullWidth: false, buttonsBelow: false, buttonsAligned: true }
const wrapped = { fullWidth: true, buttonsBelow: true, buttonsAligned: true }

test('gives wrapped text the full row and moves the buttons below it', async () => {
  const page = await openPage({ width: 480, height: 600 })

  expect(await waitFor(page, "document.querySelector('.message-field') !== null")).toBe(true)

  await page.evaluate("document.querySelector('.message-field').focus()")

  const type = async (text: string) => {
    await page.evaluate(`(() => {
      document.execCommand('selectAll')
      document.execCommand(${JSON.stringify(text)} === '' ? 'delete' : 'insertText', false, ${JSON.stringify(text)})
    })()`)

    await page.evaluate(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))',
    )

    return await page.evaluate(layout)
  }

  expect(await type('Short reply')).toEqual(inline)

  expect(await type('A reply that needs more than one line '.repeat(4))).toEqual(wrapped)

  expect(await type('Short again')).toEqual(inline)

  expect(await type('')).toEqual(inline)
})

test('lays out an unchanged draft again when the row or its buttons change width', async () => {
  const page = await openPage({ width: 480, height: 600 })

  expect(await waitFor(page, "document.querySelector('.message-field') !== null")).toBe(true)

  const change = async (script: string) => {
    await page.evaluate(script)

    await page.evaluate(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))',
    )

    return await page.evaluate(layout)
  }

  const form = "document.querySelector('.composer').style.width"
  const actions = "document.querySelector('.composer-actions').style.width"

  expect(
    await change(
      "document.querySelector('.message-field').focus() ?? document.execCommand('insertText', false, 'A reply of medium length here')",
    ),
  ).toEqual(inline)

  expect(await change(`${form} = '240px'`)).toEqual(wrapped)

  expect(await change(`${form} = ''`)).toEqual(inline)

  expect(await change(`${actions} = '300px'`)).toMatchObject({ fullWidth: true })

  expect(await change(`${actions} = ''`)).toEqual(inline)
})

test('reaches the attachment control after the draft and before Send', async () => {
  const page = await openPage({ width: 480, height: 600, body: '<body data-images>' })

  expect(await waitFor(page, "document.querySelector('.message-field') !== null")).toBe(true)

  await page.evaluate("document.querySelector('.message-field').focus()")

  await page.press('Tab')

  expect(await page.evaluate('document.activeElement.ariaLabel')).toBe('Add attachment')

  await page.press('Tab')

  expect(await page.evaluate("document.activeElement.matches('.send')")).toBe(true)
})

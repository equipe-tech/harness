import { expect, test } from 'bun:test'

import { desktopFixture } from './desktop-browser.test-utils.ts'

const desktop = desktopFixture()
const local = 'Import customers'

const refresh = async ({ click, until, page }: Awaited<ReturnType<typeof desktop>>) => {
  await click('Search')

  await until("document.activeElement === document.querySelector('.palette-input')")

  await page.cdp('Input.insertText', { text: 'Refresh environments' })

  await until(
    "document.querySelector('.palette [role=option]')?.textContent === 'Refresh environments'",
  )

  await page.press('Enter')

  await until("document.querySelector('.palette-input') === null")
}

test('a registry refresh retires parked nodes after saving edits and can discover a first node again', async () => {
  const browser = await desktop('data-paired')

  const { page, until, click, edit, shown, signal } = browser

  await click('Review checkout')

  await shown('Check the new checkout.')

  await edit('Not lost on removal')

  await click(local)

  await shown('Import them')

  await signal('unregister')

  await refresh(browser)

  await until('document.body.dataset.connected === "0"')

  await until('document.body.dataset.retired === "3"')

  expect(await page.evaluate("document.body.innerText.includes('Review checkout')")).toBe(false)

  await signal('flush')

  await until("document.body.dataset.flushed === 'true'")

  await signal('register')

  await refresh(browser)

  await click('Review checkout')

  await shown('Check the new checkout.')

  await until('document.querySelector("message-field")?.textContent === "Not lost on removal"')
})

test('a removed node whose draft cannot be saved leaves the list and keeps the note for its return', async () => {
  const browser = await desktop('data-full-storage')

  const { click, edit, shown, until, signal } = browser

  await click('Review checkout')

  await shown('Check the new checkout.')

  await edit('Unsaved note')

  await click(local)

  await shown('Import them')

  await signal('unregister')

  await refresh(browser)

  await until("!document.body.innerText.includes('Review checkout')")

  await signal('register')

  await refresh(browser)

  await click('Review checkout')

  await until('document.querySelector("message-field")?.textContent === "Unsaved note"')
})

test('removing the open node keeps its editor until the handoff, then remounts the last edit', async () => {
  const browser = await desktop()

  const { click, edit, shown, until, signal } = browser

  await click('Review checkout')

  await shown('Check the new checkout.')

  await signal('unregister')

  await refresh(browser)

  await until('document.body.dataset.retired === "2"')

  await edit('Edited after removal')

  await click('Go to Local')

  await until("document.body.dataset.retired === '3'")

  await signal('register')

  await refresh(browser)

  await click('Review checkout')

  await shown('Check the new checkout.')

  await until('document.querySelector("message-field")?.textContent === "Edited after removal"')
})

test('changing theme and background on a node updates Local, another node and the next window', async () => {
  const { page, click, shown, until } = await desktop('data-paired')

  await click('Review checkout')

  await shown('Check the new checkout.')

  await click('Settings')

  const combo =
    "[...document.querySelectorAll('main.settings-sheet button')].find(b=>b.textContent.includes('Harness '))"

  await until(`${combo} !== undefined`)

  await page.evaluate(`${combo}.click()`)

  const light =
    "[...document.querySelectorAll('[role=option]')].find(x=>x.textContent.includes('Harness Light'))"

  await until(`${light} !== undefined`)

  await page.evaluate(`${light}.click()`)

  await until("document.documentElement.dataset.theme === 'light'")

  await page.evaluate(`(async () => {
    const canvas = new OffscreenCanvas(2, 2)
    canvas.getContext('2d').fillRect(0, 0, 2, 2)
    const transfer = new DataTransfer()
    transfer.items.add(new File([await canvas.convertToBlob()], 'day.png', {type:'image/png'}))
    const input = document.querySelector('input[aria-label="Choose background"]')
    input.files = transfer.files
    input.dispatchEvent(new Event('change', {bubbles:true}))
  })()`)

  await shown('day.png')

  const assertWindow = async () => {
    await click('Settings')

    await until(`${combo} !== undefined`)

    expect(
      await page.evaluate(
        `[${combo}.textContent.includes('Harness Light'),document.body.innerText.includes('day.png')]`,
      ),
    ).toEqual([true, true])

    await click('Close Settings')
  }

  await click('Close Settings')

  await click(local)

  await shown('Import them')

  await assertWindow()

  await click('Index invoices')

  await shown('Build an invoice index.')

  await assertWindow()

  await page.navigate(await page.evaluate<string>('location.href'))

  await shown('Import them')

  await assertWindow()
})

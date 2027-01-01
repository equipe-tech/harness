import { expect } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

export const desktopFixture = () => {
  const openPage = serveBrowserFixture(
    import.meta.resolve('./App.starting-chat.browser.fixture.ts'),
    { stylesheets: ['tokens', 'styles', 'palette', 'environments'] },
  )

  const draft = 'document.querySelector("message-field")'

  return async (flags = '') => {
    const page = await openPage({
      body: `<body data-environments ${flags}>`,
      width: 1240,
      height: 820,
    })

    const until = async (condition: string) => {
      const ready = await waitFor(page, condition, 30_000)

      expect([condition, ready]).toEqual([condition, true])
    }

    const shown = (text: string) => until(`document.body.innerText.includes('${text}')`)

    const click = async (name: string) => {
      const button = `[...document.querySelectorAll('button')].find(b =>
      b.textContent.includes('${name}') || b.getAttribute('aria-label') === '${name}')`

      await until(`${button} !== undefined`)

      await page.evaluate(`${button}.click()`)
    }

    const edit = async (text: string) => {
      await until(`${draft} !== null`)

      await page.evaluate(`${draft}.focus()`)

      await page.cdp('Input.insertText', { text })
    }

    const signal = (name: string) => page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

    await shown('Review checkout')

    await shown('Index invoices')

    return { page, until, click, shown, edit, signal }
  }
}

import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const mount = serveBrowserFixture(import.meta.resolve('./speech-engine.browser.fixture.ts'))

test('speaks only with a voice of the device, and falls silent when the page closes', async () => {
  const page = await mount()

  expect(await waitFor(page, 'document.body.dataset.calls !== undefined')).toBe(true)

  expect(await page.evaluate<string>('document.body.dataset.calls')).toBe(
    'speak samantha 1.5 Hello.|failed|cancel',
  )
})

import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ClippedContent.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'pull-request'],
  extraCss: '.tall{display:flex;align-items:flex-end;height:400px}',
})

test('reveals the end of a tall description and clips it again', async () => {
  const page = await openPage({ width: 420, height: 800 })

  const button = "document.querySelector('.clipped > button')"
  const clip = "document.querySelector('.clipped-window').getBoundingClientRect()"
  const end = "document.getElementById('end').getBoundingClientRect()"

  expect(await waitFor(page, `${button}?.textContent === 'Show more'`)).toBe(true)

  expect(await page.evaluate(`[${clip}.height, ${end}.top > ${clip}.bottom]`)).toEqual([240, true])

  await page.evaluate(`${button}.click()`)

  expect(await waitFor(page, `${button}.ariaExpanded === 'true'`)).toBe(true)

  expect(await page.evaluate(`${end}.bottom <= ${clip}.bottom`)).toBe(true)

  await page.evaluate(`${button}.click()`)

  expect(await waitFor(page, `${button}.ariaExpanded === 'false'`)).toBe(true)

  expect(await page.evaluate(`${clip}.height`)).toBe(240)
})

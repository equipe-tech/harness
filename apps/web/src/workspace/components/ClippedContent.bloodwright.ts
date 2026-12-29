import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./ClippedContent.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'pull-request'],
  extraCss: '.tall{display:flex;align-items:flex-end;height:400px}',
})

test.use({ viewport: { width: 420, height: 800 } })

test('reveals the end of a tall description and clips it again', async ({ page }) => {
  await open(page)

  const toggle = page.locator('.clipped > button')
  const clip = "document.querySelector('.clipped-window').getBoundingClientRect()"
  const end = "document.getElementById('end').getBoundingClientRect()"

  await expect(toggle).toHaveText('Show more')

  expect(await page.evaluate(`[${clip}.height, ${end}.top > ${clip}.bottom]`)).toEqual([240, true])

  await toggle.click()

  await expect(toggle).toHaveAttribute('aria-expanded', 'true')

  await until(page, `${end}.bottom <= ${clip}.bottom`)

  await toggle.click()

  await expect(toggle).toHaveAttribute('aria-expanded', 'false')

  expect(await page.evaluate(`${clip}.height`)).toBe(240)
})

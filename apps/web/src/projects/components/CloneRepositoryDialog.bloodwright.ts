import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { bundleUrl, fetchText, serverUrl, until } from '../../bloodwright.test-utils.ts'

test.use({ viewport: { width: 360, height: 640 } })

const pageUrl =
  'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27"><body>'

const mount = async (page: Page) => {
  const [fixture, css] = await Promise.all([
    fetchText(bundleUrl(import.meta.resolve('./CloneRepositoryDialog.window.fixture.ts'))),
    fetchText(serverUrl('/styles?names=tokens,styles')),
  ])

  await page.goto(pageUrl)

  await page.evaluate(`(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(css)})
    document.adoptedStyleSheets = [sheet];
    ${fixture}
  })()`)
}

const search = 'document.querySelector(\'input[aria-controls="clone-repository-list"]\')'

const visibleSelection = (page: Page, position: number) =>
  until(
    page,
    `(() => {
      const list = document.getElementById('clone-repository-list')
      const row = document.getElementById(${search}?.getAttribute('aria-activedescendant'))
      if (!list?.contains(row) || row.ariaPosInSet !== '${position}' || row.ariaSelected !== 'true') {
        return false
      }
      const top = list.getBoundingClientRect().top + list.clientTop
      const rect = row.getBoundingClientRect()
      return rect.height > 0 && rect.top >= top && rect.bottom <= top + list.clientHeight
    })()`,
  )

test('scrolls the keyboard-selected repository fully into view beyond the first screen', async ({
  page,
}) => {
  await mount(page)

  await visibleSelection(page, 1)

  await page.evaluate(`${search}.focus()`)

  for (let step = 0; step < 20; step++) {
    await page.keyboard.press('ArrowDown')
  }

  await visibleSelection(page, 21)

  await page.evaluate("document.getElementById('clone-repository-list').scrollTop = 1200")

  await expect(page.locator('#clone-repository-list [aria-posinset="32"]')).toHaveCount(1)

  expect(
    await page.evaluate("document.getElementById('clone-repository-list').scrollTop > 0"),
  ).toBe(true)
})

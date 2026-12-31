import { expect, test } from 'bun:test'

import { emulateHover, serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.thread-preview.browser.fixture.ts'),
  {
    stylesheets: ['tokens', 'styles', 'thread-preview'],
  },
)

const card = "document.querySelector('.thread-preview')"
const usage = "document.querySelector('.usage-trigger')"

const row = (index: number) => `document.querySelector('#thread-row-task-${index}')`

const besideRow = (index: number) => `(() => {
  const cards = document.querySelectorAll('.thread-preview-positioner:popover-open')

  if (cards.length !== 1 || !cards[0].textContent.includes('Ask ${index}.')) return false

  const card = cards[0].getBoundingClientRect()
  const row = ${row(index)}.getBoundingClientRect()

  return card.width > 0 && card.height > 0 && card.left >= row.right && Math.abs(card.top - row.top) < 1
})()`

const openSidebar = async () => {
  const page = await openPage({ width: 1280, height: 800 })

  const until = async (condition: string, timeoutMs?: number) =>
    expect([condition, await waitFor(page, condition, timeoutMs)]).toEqual([condition, true])

  const move = (x: number, y: number) =>
    page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  const point = async (index: number, target = '.thread-title') => {
    const [x = 0, y = 0] = await page.evaluate<ReadonlyArray<number>>(
      `(({ left, top, width, height }) => [left + width / 2, top + height / 2])(${row(index)}.querySelector('${target}').getBoundingClientRect())`,
    )

    await move(x, y)
  }

  await until(`${row(2)} !== null && ${usage} !== null`, 30_000)

  await emulateHover(page, true)

  await move(900, 300)

  return { page, until, point, move }
}

test('one Escape closes the card of a resting mouse and the popover that was already open', async () => {
  const { page, until, point } = await openSidebar()

  await page.evaluate(`${usage}.click()`)

  await until(`${usage}.ariaExpanded === 'true'`)

  await point(2)

  await until(`${card} !== null`)

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' })

  await until(`${card} === null && ${usage}.ariaExpanded === 'false'`)
})

test('the buttons of a row close the card and keep it closed until the pointer is on the row', async () => {
  const { page, until, point, move } = await openSidebar()

  await point(2)

  await until(`${card} !== null`)

  await point(2, '.row-actions button')

  await until(`${card} === null`)

  await move(900, 300)

  await point(2, '.row-actions button')

  expect(await waitFor(page, `${card} !== null`, 1200)).toBe(false)

  await point(2)

  await until(`${card} !== null`)
})

test('the card stands beside the row under the pointer and follows it to another row', async () => {
  const { until, point } = await openSidebar()

  await point(0)

  await until(besideRow(0))

  await point(2)

  await until(besideRow(2))
})

test('showing a fresh branch after reusing the words leaves the card height unchanged', async () => {
  const { page, until, point } = await openSidebar()

  await point(0)

  await until(`${besideRow(0)} && ${card}.textContent.includes('preview-topic')`)

  await point(2)

  await until(besideRow(2))

  await page.evaluate(`(() => {
    const heights = document.body.dataset
    const observer = new MutationObserver(() => {
      const preview = ${card}
      if (!preview?.textContent.includes('Ask 0.')) return
      const height = preview.getBoundingClientRect().height
      if (preview.textContent.includes('preview-topic')) {
        heights.livePreviewHeight = String(height)
        observer.disconnect()
      } else {
        heights.cachedPreviewHeight = String(height)
      }
    })
    observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  })()`)

  await point(0)

  await until('document.body.dataset.livePreviewHeight !== undefined')

  const [cached, live] = await page.evaluate<ReadonlyArray<number>>(`[
    Number(document.body.dataset.cachedPreviewHeight),
    Number(document.body.dataset.livePreviewHeight)
  ]`)

  expect(cached).toBeGreaterThan(0)
  expect(live).toBe(cached)
})

const scrollFromFirstRow = async (distance: string) => {
  const opened = await openSidebar()

  const { page, until, point } = opened

  await point(0)

  await until(besideRow(0))

  const scrolled = await page.evaluate<number>(
    `(document.getElementById('workspace-sidebar').scrollTop += ${distance})`,
  )

  await until(`${card} === null`)

  expect(await waitFor(page, `${card} !== null`, 1200)).toBe(false)

  return { ...opened, scrolled }
}

test('a scroll inside a row closes the card, which opens again after the mouse moves', async () => {
  const { page, until, point, scrolled } = await scrollFromFirstRow('1')

  expect(scrolled).toBe(1)

  expect(await page.evaluate(`${row(0)}.matches(':hover')`)).toBe(true)

  await point(0, '.icon')

  await until(besideRow(0))
})

test('a row that a scroll brings under a resting mouse opens no card until the mouse moves', async () => {
  const { page, until, point } = await scrollFromFirstRow(
    `${row(2)}.getBoundingClientRect().top - ${row(0)}.getBoundingClientRect().top`,
  )

  expect(await page.evaluate(`${row(2)}.matches(':hover')`)).toBe(true)

  await point(2)

  await until(besideRow(2))
})

import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./RoomLog.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'room-log'],
  extraCss: 'main { height: 100dvh; display: grid; grid-template-rows: minmax(0, 1fr) auto; }',
})

const viewport = "document.querySelector('.room-scroll')"
const row = (index: number) => `document.querySelector('li[aria-posinset="${index}"]')`
const mounted = "document.querySelectorAll('li').length"
const jump = "document.querySelector('.jump-latest-button')"
const rect = (node: string) => `${node}?.getBoundingClientRect()`

const endVisible = (index: number) =>
  `${rect(row(index))}?.bottom <= ${rect(viewport)}?.bottom + 1 &&
   ${rect(row(index))}?.bottom > ${rect(viewport)}?.top &&
   ${viewport}.scrollHeight - ${viewport}.scrollTop - ${viewport}.clientHeight <= 1`

const opened = async (count: number, paging = false) => {
  const page = await openPage({
    width: 360,
    height: 800,
    head: '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\'">',
    body: `<body data-count="${count}" ${paging ? 'data-paging' : ''}>`,
  })

  expect(await waitFor(page, endVisible(count))).toBe(true)

  return page
}

test.each([50, 5000])('windows %i posts and follows additions only at the end', async (count) => {
  const page = await opened(count)

  expect(await page.evaluate<number>(mounted)).toBeLessThanOrEqual(60)

  await page.evaluate(`${viewport}.scrollTop = 0`)

  expect(await waitFor(page, `${rect(row(1))}?.top >= 0 && !!${jump}`)).toBe(true)

  expect(await page.evaluate<number>(mounted)).toBeLessThanOrEqual(60)

  await page.evaluate(`${viewport}.scrollTop = ${viewport}.scrollHeight`)

  expect(await waitFor(page, endVisible(count))).toBe(true)

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, endVisible(count + 1))).toBe(true)

  expect(await page.evaluate<number>(mounted)).toBeLessThanOrEqual(60)
})

test('keeps post 100 in place across an older page, new posts and a growing row above it', async () => {
  const page = await opened(145, true)

  await page.evaluate(`${viewport}.scrollTop = 0`)

  expect(await waitFor(page, `!!${row(100)} && !!document.querySelector('#prepend')`)).toBe(true)

  const top = `${rect(row(100))}?.top`

  const place = await page.evaluate<number>(`(() => {
    ${row(100)}.scrollIntoView({block: 'start'})
    const place = ${top}
    document.querySelector('#prepend').click()
    return place
  })()`)

  expect(place).toBeLessThan(2)

  const anchored = `Math.abs(${top} - ${place}) < 1`

  expect(await waitFor(page, `!!${row(95)} && ${anchored}`)).toBe(true)

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, `${jump}?.textContent.includes('3 new posts') && ${anchored}`)).toBe(
    true,
  )

  const fold = `${row(99)}.querySelector('button[aria-expanded]')`

  const before = await page.evaluate<number>(`${rect(row(99))}.height`)

  await page.evaluate(`${fold}.click()`)

  const grown = `${rect(row(99))}?.height > ${before} && Math.abs(${rect(row(99))}?.bottom - ${top}) < 1`

  expect(await waitFor(page, `${grown} && ${anchored}`)).toBe(true)

  expect(await page.evaluate(`${viewport}.scrollWidth <= ${viewport}.clientWidth`)).toBe(true)

  await page.evaluate(`${jump}.click()`)

  expect(await waitFor(page, endVisible(148))).toBe(true)
})

test('preserves an expanded pending post through confirmation, eviction and return', async () => {
  const page = await opened(50)

  await page.evaluate("document.querySelector('#pending').click()")

  expect(await waitFor(page, endVisible(51))).toBe(true)

  const fold = `${row(51)}?.querySelector('button[aria-expanded]')`

  await page.evaluate(`${fold}.click()`)

  expect(await waitFor(page, `${fold}?.ariaExpanded === 'true'`)).toBe(true)

  const stayed = await page.evaluate(`new Promise(resolve => {
    const pending = ${row(51)}
    document.querySelector('#confirm').click()
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(${row(51)} === pending)))
  })`)

  expect(stayed).toBe(true)

  expect(
    await waitFor(
      page,
      `${row(51)}?.textContent.includes('No message sent') && ${fold}?.ariaExpanded === 'true'`,
    ),
  ).toBe(true)

  await page.evaluate(`${viewport}.scrollTop = 0`)

  expect(await waitFor(page, `!!${row(1)} && !${row(51)} && !!${jump}`)).toBe(true)

  await page.evaluate(`${jump}.click()`)

  expect(await waitFor(page, `${endVisible(51)} && ${fold}?.ariaExpanded === 'true'`)).toBe(true)
})

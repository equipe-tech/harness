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

const frame = (page: Bun.WebView, change: string) =>
  page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const main = document.querySelector('main')
    const height = main.clientHeight
    const log = ${viewport}
    ${change}
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      gap: log.scrollHeight - log.scrollTop - log.clientHeight,
      jump: !!${jump}
    })))
  }))`)

const swapCards = `
  main.style.height = height + 160 + 'px'
  void log.scrollTop
  main.style.height = height + 'px'
`

test('keeps following when a card closes and another opens before the scroll event', async () => {
  const page = await opened(50)

  expect(await frame(page, swapCards)).toEqual({ gap: 0, jump: false })
})

test('keeps following through a card swap and an arrival in the same frame', async () => {
  const page = await opened(50)

  const result = await frame(
    page,
    `
    ${swapCards}
    document.querySelector('#append').click()
  `,
  )

  expect(result).toEqual({ gap: 0, jump: false })

  expect(await waitFor(page, endVisible(51))).toBe(true)
})

test('keeps following when the composer grows, even if focus moves before measurement', async () => {
  const page = await opened(50)

  const shrink = "main.style.height = height - 100 + 'px'"

  expect(await frame(page, shrink)).toEqual({ gap: 0, jump: false })

  const focused = await frame(
    page,
    `
    ${shrink}
    ${row(50)}.querySelector('button').focus({ preventScroll: true })
  `,
  )

  expect(focused).toEqual({ gap: 0, jump: false })
})

test('a jump to an older post wins over a resize and an arrival in the same frame', async () => {
  const page = await opened(50)

  const place = await page.evaluate<number>(`(() => {
    const log = ${viewport}
    const main = document.querySelector('main')
    const height = main.clientHeight
    const target = [...log.querySelectorAll('li')].findLast(item =>
      item.getBoundingClientRect().bottom < log.getBoundingClientRect().top
    )
    target.scrollIntoView({ block: 'start' })
    main.style.height = height - 100 + 'px'
    document.querySelector('#append').click()
    return Number(target.ariaPosInSet)
  })()`)

  const offset = `${rect(row(place))}?.top - ${rect(viewport)}.top`

  expect(await waitFor(page, `${jump}?.textContent.includes('1 new post')`)).toBe(true)

  const offsets = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const main = document.querySelector('main')
    const height = main.clientHeight
    const positions = [${offset}]
    main.style.height = height + 360 + 'px'
    positions.push(${offset})
    main.style.height = height + 100 + 'px'
    positions.push(${offset})
    requestAnimationFrame(() => {
      positions.push(${offset})
      main.style.height = height + 'px'
      positions.push(${offset})
      requestAnimationFrame(() => resolve([...positions, ${offset}]))
    })
  }))`)

  expect(offsets).toEqual([0, 0, 0, 0, 0, 0])
})

test('resumes following when the reader reaches the end just before the viewport shrinks', async () => {
  const page = await opened(50)

  await page.evaluate(`${viewport}.scrollTop -= 180`)

  expect(await waitFor(page, `!!${jump}`)).toBe(true)

  const result = await frame(
    page,
    `
    log.scrollTop = log.scrollHeight
    main.style.height = height - 100 + 'px'
  `,
  )

  expect(result).toEqual({ gap: 0, jump: false })

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, endVisible(51))).toBe(true)
})

test('keeps following when fractional heights round on opposite sides of a pixel', async () => {
  const page = await opened(50)

  await frame(page, "main.style.height = height + 0.25 + 'px'")

  const result = await frame(
    page,
    `
    main.style.height = height + 160.625 + 'px'
    void log.scrollTop
    main.style.height = height - 100 + 'px'
  `,
  )

  expect(result).toEqual({ gap: 0, jump: false })
})

test('resumes at the end when the whole log fits after a resize', async () => {
  const page = await opened(8)

  await frame(page, "main.style.height = '220px'")

  await page.evaluate(`${viewport}.scrollTop = 0`)

  expect(await waitFor(page, `!!${jump}`)).toBe(true)

  const result = await frame(page, "main.style.height = '700px'")

  expect(result).toEqual({ gap: 0, jump: false })
})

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

  expect(await waitFor(page, `${fold}?.ariaExpanded === 'true' && ${endVisible(51)}`)).toBe(true)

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

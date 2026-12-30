import { expect, test } from 'bun:test'

import { waitFor } from '../../browser.test-utils.ts'
import {
  atEnd,
  deliveryGaps,
  endVisible,
  frame,
  headings,
  held,
  jump,
  mounted,
  opened,
  pendingPage,
  rect,
  row,
  startKey,
  viewport,
} from './RoomLog.browser.fixture.ts'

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

test.each([320, 360])(
  'addressed posts keep You whole and a former member’s long byline inside %i px',
  async (width) => {
    expect(await headings(width)).toEqual({ lines: 1, fits: true, links: 4, timeInView: true })
  },
)

test('a delivery stays closer to its post than the next, including wrapped failures and resend', async () => {
  const { page, gaps } = await deliveryGaps()

  expect(await page.evaluate(`!!${row(4)}.querySelector('.room-sent button')`)).toBe(true)

  expect(
    await page.evaluate(`(() => {
    const failure = ${row(5)}.querySelector('.room-sent span')
    return failure.clientHeight > parseFloat(getComputedStyle(failure).lineHeight)
  })()`),
  ).toBe(true)

  expect(
    await page.evaluate(`[...document.querySelectorAll('.room-post')].every(row => {
    const copy = row.querySelector('.copy-action button').getBoundingClientRect()
    const text = row.querySelector('.room-text').getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(row.querySelector('.room-sent'))
    return copy.width >= 28 && copy.height >= 28 && text.right <= copy.left &&
      [...range.getClientRects()].every(rect => rect.right <= copy.left || rect.top >= copy.bottom)
  })`),
  ).toBe(true)

  for (const { above, below } of gaps) {
    expect(above).toBeLessThan(below)
  }
})

test('a continuous upward scroll through tall posts keeps the reader on the same post at release', async () => {
  const page = await held('fling')

  expect(await page.evaluate('window.released')).toEqual({ before: 17, during: 17, filled: true })

  const line = `${rect(viewport)}.top + 16`
  const same = `${rect(row(17))}?.top <= ${line} && ${rect(row(17))}?.bottom > ${line}`

  expect(await waitFor(page, `${viewport}.scrollTop > 0 && ${same}`)).toBe(true)
})

test('reversing the same gesture leaves no blank space after the last post', async () => {
  const page = await held('reverse')

  expect(await page.evaluate('window.released')).toEqual({ filled: true })

  expect(await waitFor(page, atEnd(50))).toBe(true)
})

test('a drag within the original end threshold follows a post that arrives during the gesture', async () => {
  const page = await held('drag')

  expect(await waitFor(page, `!!${row(51)}`)).toBe(true)

  await page.evaluate("document.dispatchEvent(new Event('continue-drag'))")

  expect(await page.evaluate('window.released')).toEqual({ jumped: false })

  expect(await waitFor(page, `${atEnd(51)} && !${jump}`)).toBe(true)
})

test.each(['Home', 'Cmd+Up'])(
  '%s reaches post one even while a fling is at the temporary top',
  async (key) => {
    const page = await held('interrupt')

    await page.evaluate('window.climbed')

    await startKey(page, key)

    expect(await page.evaluate('window.released')).toMatchObject({ during: 17 })

    const first = `${rect(row(1))}?.top === ${rect(viewport)}.top`

    expect(await waitFor(page, `${viewport}.scrollTop === 0 && ${first}`)).toBe(true)
  },
)

test('the top stays at zero when the first visible post is remeasured without a prepend', async () => {
  const page = await opened(145, 'data-paging')

  await page.evaluate(`${viewport}.scrollTop = 0`)

  expect(await waitFor(page, `!!${row(96)} && !!document.querySelector('#prepend')`)).toBe(true)

  await frame(page, `${row(96)}.querySelector('.room-by').style.paddingBlockStart = '68px'`)

  expect(await page.evaluate(`${viewport}.scrollTop`)).toBe(0)
})

test('growing a post above the reader keeps the text steady without retargeting a scroll', async () => {
  const page = await opened(145, 'data-paging')

  await frame(page, 'log.scrollTop = 1240')

  const positions = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const log = ${viewport}
    const origin = log.scrollTop
    const reading = [...log.querySelectorAll('li')].find(item =>
      item.getBoundingClientRect().top > log.getBoundingClientRect().top
    )
    const start = reading.getBoundingClientRect().top
    const position = () => [log.scrollTop - origin, reading.getBoundingClientRect().top - start]
    log.addEventListener('scrollend', () => {
      const moving = position()
      requestAnimationFrame(() => resolve({ moving, settled: position() }))
    }, { capture: true, once: true })
    log.scrollTop -= 8
    log.dispatchEvent(new Event('scroll'))
    const above = reading.previousElementSibling.previousElementSibling
    above.querySelector('.room-by').style.paddingBlockEnd = '68px'
  }))`)

  expect(positions).toEqual({ moving: [-8, 8], settled: [60, 8] })
})

test.each([
  ['Home', 'start'],
  ['End', 'end'],
])('%s reaches the edge when rows grow during the scroll', async (key, edge) => {
  const page = await opened(145, 'data-paging')

  await frame(page, 'log.scrollTop = 1240')

  await page.evaluate(`(() => {
    const log = ${viewport}
    log.focus()
    window.settled = new Promise(resolve => {
      log.addEventListener('scroll', () => {
        log.style.setProperty('--control-height-xs', '112px')
        log.addEventListener('scrollend', () => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve({
            start: log.scrollTop,
            end: log.scrollHeight - log.scrollTop - log.clientHeight
          })))
        }, { once: true })
      }, { once: true })
    })
  })()`)

  await page.press(key)

  expect(await page.evaluate('window.settled')).toMatchObject({ [edge]: 0 })
})

test.each([
  ['date', 'data-paging'],
  ['date and author', 'data-paging data-consecutive'],
])('Home keeps the text in place when paging removes the %s', async (_, attributes) => {
  const page = await opened(145, attributes)

  const text = `${row(96)}?.querySelector('.room-text')`
  const top = `${rect(text)}?.top`

  await page.evaluate(`${viewport}.focus()`)

  await page.press('Home')

  expect(
    await waitFor(page, `${viewport}.scrollTop === 0 && !!document.querySelector('#prepend')`),
  ).toBe(true)

  await frame(page, '')

  const before = await page.evaluate<number>(top)

  await page.evaluate("document.querySelector('#prepend').click()")

  expect(
    await waitFor(
      page,
      `${rect(row(95))}?.bottom <= ${top} && !${row(96)}?.querySelector('.room-day')`,
    ),
  ).toBe(true)

  expect(Math.abs((await page.evaluate<number>(top)) - before)).toBeLessThan(1)
})

test.each(['Home', 'Cmd+Up'])(
  '%s anchors the first text even when the page arrives on keydown',
  async (key) => {
    const { page, above, anchored } = await pendingPage()

    await page.evaluate(`${viewport}.addEventListener('keydown', () => {
      document.querySelector('#prepend').click()
    }, { once: true })`)

    await startKey(page, key)

    expect(await waitFor(page, above)).toBe(true)

    await frame(page, '')

    expect(await page.evaluate(anchored)).toBe(true)
  },
)

test('the text stays at the top when a prepend beats the scroll event and removes its heading', async () => {
  const { page, above, anchored } = await pendingPage()

  await frame(
    page,
    `
    log.scrollTop = 0
    document.querySelector('#prepend').click()
  `,
  )

  expect(await waitFor(page, above)).toBe(true)

  expect(await page.evaluate(anchored)).toBe(true)
})

test('prepending mid-fling preserves the native target and the text when the gesture settles', async () => {
  const { page, above, anchored } = await pendingPage()

  await page.evaluate("document.dispatchEvent(new Event('pagingFling'))")

  expect(await waitFor(page, above)).toBe(true)

  expect(await page.evaluate(`${viewport}.scrollTop`)).toBe(80)

  await page.evaluate("document.dispatchEvent(new Event('continue-fling'))")

  expect(await waitFor(page, `${viewport}.scrollTop > 160 && ${anchored}`)).toBe(true)
})

test('keeps post 100 in place across an older page, new posts and a growing row above it', async () => {
  const page = await opened(145, 'data-paging')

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

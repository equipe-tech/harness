import { expect } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./RoomLog.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'room-log'],
  extraCss: `
    main { height: 100dvh; display: grid; grid-template-rows: minmax(0, 1fr) auto; }
    [data-tall] .room-scroll { scrollbar-gutter: stable; height: 684px; }
    [data-jumping] .room-post:not(:has(.room-day)) { height: 64px; }
  `,
})

export const viewport = "document.querySelector('.room-scroll')"
export const row = (index: number) => `document.querySelector('li[aria-posinset="${index}"]')`
export const mounted = "document.querySelectorAll('li').length"
export const jump = "document.querySelector('.jump-latest-button')"
export const rect = (node: string) => `${node}?.getBoundingClientRect()`

export const swapCards = `
  main.style.height = height + 160 + 'px'
  void log.scrollTop
  main.style.height = height + 'px'
`

export const endVisible = (index: number) =>
  `${rect(row(index))}?.bottom <= ${rect(viewport)}?.bottom + 1 &&
   ${rect(row(index))}?.bottom > ${rect(viewport)}?.top &&
   ${viewport}.scrollHeight - ${viewport}.scrollTop - ${viewport}.clientHeight <= 1`

export const opened = async (count: number, attributes = '') => {
  const page = await openPage({
    width: 360,
    height: 800,
    head: '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\'">',
    body: `<body data-count="${count}" ${attributes}>`,
  })

  expect(await waitFor(page, endVisible(count))).toBe(true)

  return page
}

export const frame = (page: Bun.WebView, change: string) =>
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

export const pendingPage = async () => {
  const page = await opened(145, 'data-paging data-consecutive')

  await frame(page, 'log.focus(); log.scrollTop = 160')

  expect(await waitFor(page, `!!${row(96)} && !!document.querySelector('#prepend')`)).toBe(true)

  const top = `${rect(`${row(96)}?.querySelector('.room-text')`)}?.top`

  const origin = await page.evaluate<number>(`${top} + ${viewport}.scrollTop`)

  const above = `${rect(row(95))}?.bottom <= ${top}`
  const anchored = `Math.abs(${top} - ${origin}) <= 1`

  return { page, above, anchored }
}

const postAtTop = (page: Bun.WebView) =>
  page.evaluate(`(() => {
    const log = ${viewport}
    const line = log.getBoundingClientRect().top
    const post = [...log.querySelectorAll('li')].find(row => row.getBoundingClientRect().bottom > line)
    return post && { post: Number(post.ariaPosInSet), offset: line - post.getBoundingClientRect().top }
  })()`)

export const releaseAtZero = async () => {
  const page = await opened(50, 'data-tall')

  await page.evaluate(`(() => {
    const log = ${viewport}
    window.hold = event => event.stopImmediatePropagation()
    log.addEventListener('scrollend', window.hold, true)
    log.scrollTop -= 1040
  })()`)

  expect(await waitFor(page, `!!${row(32)}`)).toBe(true)

  const pastMounted = await page.evaluate(`(() => {
    const log = ${viewport}
    log.scrollTop = 0
    log.dispatchEvent(new Event('scroll'))
    const past = log.querySelector('li').getBoundingClientRect().top > log.getBoundingClientRect().bottom
    log.removeEventListener('scrollend', window.hold, true)
    log.dispatchEvent(new Event('scrollend'))
    return past && !${row(5)}
  })()`)

  expect(pastMounted).toBe(true)

  expect(await waitFor(page, `!!${row(5)}`)).toBe(true)

  return postAtTop(page)
}

export const jumpDuringPaging = async (direction: string) => {
  const page = await opened(245, 'data-paging data-jumping')

  await frame(page, 'log.scrollTop = 160')

  expect(await waitFor(page, "!!document.querySelector('#prepend')")).toBe(true)

  const target = await page.evaluate<number>(`(() => {
    const log = ${viewport}
    const last = log.querySelector('li:last-child')
    const end = last.getBoundingClientRect().bottom - log.getBoundingClientRect().top + log.scrollTop
    const firstUnmeasured = Number(last.ariaPosInSet) + 1
    return end + (180 - firstUnmeasured) * 72 + 13
  })()`)

  if (direction === 'up') {
    await frame(page, 'log.scrollTop = log.scrollHeight - log.clientHeight - 150')
  }

  const pastMounted = await page.evaluate(`(() => {
    const log = ${viewport}
    const line = log.getBoundingClientRect().top
    log.scrollTop = ${target}
    log.dispatchEvent(new Event('scroll'))
    const past = [...log.querySelectorAll('li')].every(row => {
      const { top, bottom } = row.getBoundingClientRect()
      return bottom < line || top > line + log.clientHeight
    })
    document.querySelector('#prepend').click()
    return past
  })()`)

  expect(pastMounted).toBe(true)

  expect(await waitFor(page, "!document.querySelector('#prepend')")).toBe(true)

  await frame(page, '')

  return postAtTop(page)
}

export const edgeKey = async (page: Bun.WebView, key: string) => {
  if (key === 'Home' || key === 'End') {
    return page.press(key)
  }

  const arrow = key === 'Cmd+Up' ? 'ArrowUp' : 'ArrowDown'

  for (const type of ['keyDown', 'keyUp']) {
    await page.cdp('Input.dispatchKeyEvent', { type, key: arrow, modifiers: 4 })
  }
}

const gesture = async (page: Bun.WebView, motion: string) => {
  await page.evaluate(`(() => {
    window.released = new Promise(done => {
      document.addEventListener('released', event => done(event.detail), { once: true })
    })
    window.climbed = new Promise(done => document.addEventListener('climbed', () => done(true), { once: true }))
    document.dispatchEvent(new Event('${motion}'))
  })()`)

  return page
}

export const held = async (motion: string, batch = 1) =>
  gesture(await opened(50, `data-tall data-batch="${batch}"`), motion)

export const interruptAtTop = async (key: string) => {
  const page = await held('interrupt')

  await page.evaluate('window.climbed')

  expect(await postAtTop(page)).toEqual({ post: 17, offset: 88 })

  await edgeKey(page, key)

  expect(await page.evaluate('window.released')).toEqual({ before: 17, during: 17, filled: true })

  return page
}

export const releasedPost = async (motion: string) => {
  const page = await held(motion)

  expect(await page.evaluate('window.released')).toEqual({ before: 17, during: 17, filled: true })

  expect(await waitFor(page, `${viewport}.scrollTop > 0`)).toBe(true)

  return postAtTop(page)
}

export const droppedPage = async (retained: boolean, moving: boolean) => {
  const page = await opened(100)

  await frame(page, `log.scrollTop = ${retained ? 5200 : 1400}`)

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, `${jump}?.textContent.includes('1 new post')`)).toBe(true)

  if (moving) {
    await gesture(page, 'reconnect')

    await frame(page, '')
  }

  const reading = await page.evaluate<{ post: number; top: number }>(`(() => {
    const log = ${viewport}
    const line = log.getBoundingClientRect().top
    const row = [...log.querySelectorAll('li')].find(item => item.getBoundingClientRect().bottom > line)
    const top = row.querySelector('.room-text').getBoundingClientRect().top
    document.querySelector('#drop').click()
    return { post: Number(row.ariaPosInSet), top }
  })()`)

  expect(reading.post > 50).toBe(retained)

  expect(await waitFor(page, "!document.querySelector('#drop')")).toBe(true)

  const stays = retained
    ? `Math.abs(${rect(`${row(reading.post)}?.querySelector('.room-text')`)}?.top - ${reading.top}) <= 1`
    : `Math.abs(${rect(row(51))}?.top - ${rect(viewport)}.top) <= 1`

  const state = `({ stays: ${stays}, unread: ${jump}?.textContent })`

  await frame(page, '')

  const held = await page.evaluate(state)

  if (moving) {
    await frame(page, "document.dispatchEvent(new Event('continue-scroll'))")
  }

  return [held, await page.evaluate(state)]
}

export const descended = async (distance: number) => {
  const page = await opened(50, `data-tall data-distance="${distance}"`)

  await page.evaluate(`${viewport}.focus()`)

  await page.press('Home')

  expect(await waitFor(page, `!!${row(1)} && !!${jump}`)).toBe(true)

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, `${jump}?.textContent.includes('1 new post')`)).toBe(true)

  return gesture(page, 'descend')
}

export const atEnd = (index: number) =>
  `${endVisible(index)} && ${viewport}.scrollHeight === ${viewport}.scrollTop + ${viewport}.clientHeight`

export const readingLine = (index: number | null) => {
  if (index === null) {
    return 'false'
  }

  const line = `${rect(viewport)}.top + 16`
  const post = rect(row(index))

  return `${post}?.top <= ${line} && ${post}?.bottom > ${line}`
}

export const headings = async (width: number) => {
  const page = await opened(2, 'data-addressed')

  await frame(page, `main.style.width = '${width}px'`)

  return page.evaluate(`(() => {
    const range = document.createRange()
    range.selectNodeContents(${row(1)}.querySelector('strong'))
    const former = ${row(2)}.querySelector('.room-by')
    return {
      lines: range.getClientRects().length,
      fits: ${viewport}.scrollWidth <= ${viewport}.clientWidth,
      links: former.querySelectorAll('a').length,
      timeInView: former.querySelector('time').getBoundingClientRect().right <= former.getBoundingClientRect().right
    }
  })()`)
}

export const deliveryGaps = async () => {
  const page = await opened(6, 'data-deliveries data-consecutive')

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await frame(page, '')

  const gaps = await page.evaluate<
    Array<{ above: number; below: number }>
  >(`[1, 3, 4, 5].map(index => {
    const row = document.querySelector('li[aria-posinset="' + index + '"]')
    const text = row.querySelector('.room-text').getBoundingClientRect()
    const next = row.nextElementSibling.querySelector('.room-text').getBoundingClientRect()
    const line = row.querySelector('.room-sent')
    const status = (line.querySelector('span') ?? line).getBoundingClientRect()
    return { above: status.top - text.bottom, below: next.top - line.getBoundingClientRect().bottom }
  })`)

  return { page, gaps }
}

export const growingRows = async () => {
  const page = await opened(145, 'data-paging')

  await frame(page, 'log.scrollTop = 1240')

  await page.evaluate(`(() => {
    const log = ${viewport}
    log.focus()
    log.addEventListener('scroll', () => {
      log.style.setProperty('--control-height-xs', '112px')
      log.addEventListener('scrollend', () => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          window.settled = {
            start: log.scrollTop,
            end: log.scrollHeight - log.scrollTop - log.clientHeight
          }
        }))
      }, { once: true })
    }, { once: true })
  })()`)

  return page
}

export const jumpOffsets = async () => {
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

  return page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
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
}

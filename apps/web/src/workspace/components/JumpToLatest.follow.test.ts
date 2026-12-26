import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./JumpToLatest.follow.fixture.ts'))

test('follows the sheet timeline from inside the composer and resumes after a jump', async () => {
  const page = await openPage({ width: 360, head: '<title>Jump to latest</title>' })

  const control = "document.querySelector('.jump-latest')"
  const timeline = "document.querySelector('.timeline')"

  await page.evaluate(`${timeline}.scrollTop = 1800`)

  expect(await waitFor(page, `${control}.inert`, 2000)).toBe(true)

  await page.evaluate(`${timeline}.scrollTop = 0`)

  expect(await waitFor(page, `!${control}.inert`, 2000)).toBe(true)

  await page.evaluate("document.querySelector('.jump-latest-button').click()")

  expect(await waitFor(page, `${control}.inert`, 2000)).toBe(true)

  expect(await waitFor(page, `${timeline}.scrollTop === 1800`, 2000)).toBe(true)
})

test('reaches the remeasured bottom at the first scrollend of a virtualized jump', async () => {
  const page = await openPage({
    width: 360,
    head: '<title>Virtualized jump</title>',
    body: '<body data-windowed>',
    reducedMotion: 'no-preference',
  })

  expect(await waitFor(page, "!document.querySelector('.jump-latest').inert", 2000)).toBe(true)

  const firstEnd = await page.evaluate(`new Promise(resolve => {
    const timeline = document.querySelector('.timeline')
    timeline.addEventListener('scrollend', () => {
      resolve({ top: timeline.scrollTop, bottom: timeline.scrollHeight - timeline.clientHeight })
    }, { once: true })
    document.querySelector('.jump-latest-button').click()
  })`)

  expect(firstEnd).toEqual({ top: 2200, bottom: 2200 })
})

test('jumps immediately when the saved motion choice overrides an animated OS', async () => {
  const page = await openPage({ reducedMotion: 'no-preference' })

  expect(await waitFor(page, "!document.querySelector('.jump-latest').inert")).toBe(true)

  const jump = await page.evaluate(`(async () => {
    document.documentElement.dataset.motion = 'On'
    const timeline = document.querySelector('.timeline')
    const changes = []
    const observer = new MutationObserver(records => changes.push(...records))
    observer.observe(timeline, { attributes: true, attributeFilter: ['data-navigating'] })
    const done = new Promise(resolve => timeline.addEventListener('scroll', resolve, { once: true }))
    document.querySelector('.jump-latest-button').click()
    await done
    observer.disconnect()
    return [timeline.scrollTop, changes.length]
  })()`)

  expect(jump).toEqual([1800, 0])
})

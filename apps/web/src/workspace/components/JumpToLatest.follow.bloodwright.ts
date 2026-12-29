import { expect, test } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./JumpToLatest.follow.fixture.ts'))

test.describe('on a narrow sheet', () => {
  test.use({ viewport: { width: 360, height: 600 } })

  test('follows the sheet timeline from inside the composer and resumes after a jump', async ({
    page,
  }) => {
    await open(page, { head: '<title>Jump to latest</title>' })

    const control = "document.querySelector('.jump-latest')"
    const timeline = "document.querySelector('.timeline')"

    await page.evaluate(`${timeline}.scrollTop = 1800`)

    await until(page, `${control}.inert`, 2000)

    await page.evaluate(`${timeline}.scrollTop = 0`)

    await until(page, `!${control}.inert`, 2000)

    await page.locator('.jump-latest-button').click()

    await until(page, `${control}.inert`, 2000)

    await until(page, `${timeline}.scrollTop === 1800`, 2000)
  })

  test('reaches the remeasured bottom at the first scrollend of a virtualized jump', async ({
    page,
  }) => {
    await emulateMedia(page, { 'prefers-reduced-motion': 'no-preference' })

    await open(page, { head: '<title>Virtualized jump</title>', body: '<body data-windowed>' })

    await until(page, "!document.querySelector('.jump-latest').inert", 2000)

    const firstEnd = await page.evaluate(`new Promise(resolve => {
      const timeline = document.querySelector('.timeline')
      timeline.addEventListener('scrollend', () => {
        resolve({ top: timeline.scrollTop, bottom: timeline.scrollHeight - timeline.clientHeight })
      }, { once: true })
      document.querySelector('.jump-latest-button').click()
    })`)

    expect(firstEnd).toEqual({ top: 2200, bottom: 2200 })
  })
})

test.describe('on a wide sheet', () => {
  test.use({ viewport: { width: 800, height: 600 } })

  test('jumps immediately when the saved motion choice overrides an animated OS', async ({
    page,
  }) => {
    await emulateMedia(page, { 'prefers-reduced-motion': 'no-preference' })

    await open(page)

    await until(page, "!document.querySelector('.jump-latest').inert")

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
})

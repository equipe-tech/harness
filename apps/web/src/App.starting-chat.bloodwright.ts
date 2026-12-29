import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until as untilTrue } from './bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./App.starting-chat.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const row = `[...document.querySelectorAll('.sidebar button')].find(({ textContent }) => textContent.includes('Import customers'))`
const newChat = `[...document.querySelectorAll('button')].find(({ textContent }) => textContent.startsWith('New chat'))`

const layout = `(() => {
  const box = (name) => document.querySelector('.sheet ' + name).getBoundingClientRect()

  const boxes = ['.composer', '.message-field', '.composer .send', ':is(.message-pending, .message-user)']
    .map((name) => {
      const { x, y, width, height } = box(name)

      return [name, [x, y, width, height].map(Math.round)]
    })

  return JSON.stringify([...boxes, Math.round(box(':is(.thread-setup, .working-line)').y)])
})()`

const written = async (page: Page, reducedMotion: 'reduce' | 'no-preference') => {
  const until = (condition: string) => untilTrue(page, condition, 30_000)

  const enter = async (phase: string, condition: string) => {
    await page.evaluate(`document.dispatchEvent(new Event('${phase}'))`)

    await until(condition)
  }

  await emulateMedia(page, { 'prefers-reduced-motion': reducedMotion })

  await open(page)

  await until(`${newChat} !== undefined && ${row} !== undefined`)

  await page.evaluate(`${newChat}.click()`)

  await page.locator('.new-chat message-field').fill('Fix the login')

  await expect(page.locator('.composer .send')).toBeEnabled({ timeout: 30_000 })

  return { until, enter }
}

test.describe('at 1200 pixels', () => {
  test.use({ viewport: { width: 1200, height: 800 } })

  test('a send glides the composer from the center to its dock across the opening of the thread', async ({
    page,
  }) => {
    await written(page, 'no-preference')

    const [typed = 0, sent = 0, gliding = 0, opened = 0, docked = 0] = await page.evaluate<
      ReadonlyArray<number>
    >(`(async () => {
    const top = () => document.querySelector('.composer').getBoundingClientRect().top
    const typed = top()

    document.querySelector('.composer .send').click()
    await new Promise(requestAnimationFrame)

    const centered = document.querySelector('.composer')
    const glides = document.getAnimations().filter((animation) => animation.constructor === Animation)
    glides.forEach((animation) => animation.pause())
    glides.forEach((animation) => { animation.currentTime = 0 })
    const sent = top()
    glides.forEach((animation) => { animation.currentTime = 100 })
    const gliding = top()

    const swapped = new Promise((resolve) => {
      new MutationObserver((_, observer) => {
        if (document.querySelector('.composer') === centered) return
        observer.disconnect()
        resolve(top())
      }).observe(document.body, { childList: true, subtree: true })
    })
    document.dispatchEvent(new Event('open'))
    const opened = await swapped

    document.querySelector('.composer').getAnimations().forEach((animation) => animation.finish())

    return [typed, sent, gliding, opened, top()].map(Math.round)
  })()`)

    expect(sent).toBe(typed)

    expect(opened).toBe(gliding)

    expect(gliding > typed).toBe(true)

    expect(docked > gliding).toBe(true)
  })

  test('leaving the sent chat ends the glide without moving the thread that opens', async ({
    page,
  }) => {
    await written(page, 'no-preference')

    const left = await page.evaluate(`(async () => {
    const glides = () => document.getAnimations().filter((animation) => animation.constructor === Animation)

    document.querySelector('.composer .send').click()
    await new Promise(requestAnimationFrame)
    const sent = glides()
    sent.forEach((animation) => animation.pause())

    const opened = new Promise((resolve) => {
      new MutationObserver((_, observer) => {
        if (document.querySelector('.sheet .message-user') === null) return
        observer.disconnect()
        resolve()
      }).observe(document.body, { childList: true, subtree: true })
    })
    const other = ${row}
    other.click()
    await opened
    await new Promise(requestAnimationFrame)

    return [
      sent.length > 0,
      sent.every(({ playState }) => playState === 'idle'),
      glides().length,
      document.querySelectorAll('.new-chat-greeting').length,
    ]
  })()`)

    expect(left).toEqual([true, true, 0, 0])
  })
})

for (const width of [1200, 500]) {
  test.describe(`with reduced motion at ${width} pixels`, () => {
    test.use({ viewport: { width, height: 800 } })

    test(`keeps the message and the composer in place from send to the first run at ${width} pixels`, async ({
      page,
    }) => {
      const { until, enter } = await written(page, 'reduce')

      await page.locator('.composer .send').click()

      await until("document.querySelector('.composer[aria-disabled]') !== null")

      const sent = await page.evaluate<string>(layout)

      await enter('open', "document.querySelector('.sheet-home') === null")

      expect(await page.evaluate<string>(layout)).toBe(sent)

      await enter('prepare', "document.querySelector('time.timeline-time') !== null")

      expect(await page.evaluate<string>(layout)).toBe(sent)

      await enter('fail', "document.querySelector('.startup-failure') !== null")

      expect(await page.evaluate<string>(layout)).toBe(sent)

      await enter('run', "document.querySelector('.composer:not([aria-disabled])') !== null")

      expect(await page.evaluate<string>(layout)).toBe(sent)
    })
  })
}

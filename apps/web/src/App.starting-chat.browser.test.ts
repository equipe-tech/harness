import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.starting-chat.browser.fixture.ts'),
  {
    stylesheets: ['tokens', 'styles'],
  },
)

const editable = `document.querySelector('.new-chat message-field')`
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

const written = async (width: number, reducedMotion: 'reduce' | 'no-preference') => {
  const page = await openPage({ width, height: 800, reducedMotion })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition, 30_000)]).toEqual([condition, true])

  const enter = async (phase: string, condition: string) => {
    await page.evaluate(`document.dispatchEvent(new Event('${phase}'))`)

    await until(condition)
  }

  await until(`${newChat} !== undefined && ${row} !== undefined`)

  await page.evaluate(`${newChat}.click()`)

  await until(`${editable} !== null`)

  await page.evaluate(`${editable}.focus()`)

  await page.cdp('Input.insertText', { text: 'Fix the login' })

  await until("document.querySelector('.composer .send:not(:disabled)') !== null")

  return { page, until, enter }
}

test('a send glides the composer from the center to its dock across the opening of the thread', async () => {
  const { page } = await written(1200, 'no-preference')

  const tops = await page.evaluate<ReadonlyArray<number>>(`(async () => {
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

  const [typed = 0, sent, gliding = 0, opened, docked] = tops

  expect(sent).toBe(typed)

  expect(opened).toBe(gliding)

  expect(gliding).toBeGreaterThan(typed)

  expect(docked).toBeGreaterThan(gliding)
})

test('leaving the sent chat ends the glide without moving the thread that opens', async () => {
  const { page } = await written(1200, 'no-preference')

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

test.each([1200, 500])(
  'keeps the message and the composer in place from send to the first run at %i pixels',
  async (width) => {
    const { page, until, enter } = await written(width, 'reduce')

    await page.evaluate("document.querySelector('.composer .send').click()")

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
  },
)

import { expect } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const open = serveBrowserFixture(import.meta.resolve('./App.rooms.browser.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'group-looks',
    'sidebar-channel',
    'inbox',
    'lifecycle-actions',
    'lifecycle-views',
    'pull-request',
    'room-panel',
    'board-panel',
    'room-members',
    'room-composer',
    'room-log',
  ],
})

export const opener = '[aria-label="Open room for Checkout"]'
export const heading = 'aside[aria-label="Room"] h2'
export const post = 'message-field[aria-label="Room post"]'
export const question = '.sheet .composer-area[aria-label="Question"]'
export const reply = 'message-field[aria-label="Message draft"]'

export const element = (selector: string) => `document.querySelector('${selector}')`
export const focused = (selector: string) => `document.activeElement === ${element(selector)}`

export const mouseClick = async (page: Bun.WebView, selector: string) => {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const {left, top, width, height} = ${element(selector)}.getBoundingClientRect()
    return {x: left + width / 2, y: top + height / 2}
  })()`)

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
}

export const mounted = async (width: number, body = '<body>', height = 800) => {
  const page = await open({
    width,
    height,
    body,
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
  })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const click = async (selector: string) => {
    await until(`!!${element(selector)}`)

    await page.evaluate(`${element(selector)}.click()`)
  }

  await until(`!!${element(reply)} || !!${element(question)}`)

  return { page, until, click }
}

export const savedRoom = async () => {
  const room = await mounted(1440)

  const { page, click, until } = room

  await click(opener)

  await until(focused(heading))

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'Saved' })

  await until(`${element(post)}.textContent === 'Saved'`)

  const toggle = async (open: boolean) => {
    await page.evaluate("document.dispatchEvent(new Event('change-room'))")

    await until(`${open ? '!!' : '!'}${element(post)}`)
  }

  await toggle(false)

  const reopenedAfterDialog = async (turnOn: string, close: string) => {
    await toggle(false)

    await page.evaluate(`${element(turnOn)}.focus()`)

    await page.evaluate("document.body.appendChild(document.createElement('dialog')).open = true")

    await toggle(true)

    await page.evaluate("document.querySelector('dialog[open]').remove()")

    await toggle(false)

    await page.evaluate(`${element(close)}.focus()`)

    await toggle(true)

    return page.evaluate(focused(close))
  }

  return { ...room, toggle, reopenedAfterDialog }
}

export const failedAction = (label: 'Edit' | 'Discard') =>
  `[...document.querySelectorAll('.room-sent button')].find(button => button.textContent === '${label}')`

export const failedPost = async (width: number) => {
  const opened = await mounted(width)

  const { page, click, until } = opened

  await click('[aria-label="Open room"]')

  await until(`!!${element(post)}`)

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'First' })

  await until(`!!${element('button[aria-label="Post to the room"]:enabled')}`)

  await page.press('Enter')

  await until(`!!${failedAction('Discard')}`)

  const resolve = async (label: 'Edit' | 'Discard') => {
    await page.evaluate(`${failedAction(label)}.focus()`)

    await page.press('Enter')

    await until(`!${element('.room-sent')}`)
  }

  return { ...opened, resolve }
}

export const options = '[aria-label="Room options for Checkout"]'

export const confirming = async (refusal = '') => {
  const { page, click, until } = await mounted(1440, `<body data-refusal="${refusal}">`)

  if (refusal === 'Remove') {
    await page.evaluate("document.dispatchEvent(new Event('remove-billing'))")
  } else {
    await click(opener)

    await click(options)

    await until(`!!${element('[role="menuitem"]')}`)

    await page.press('End')

    await page.press('Enter')
  }

  await until(`document.activeElement.textContent === 'Cancel'`)

  const opacity = (selector: string) =>
    page.evaluate<string>(`getComputedStyle(${element(selector)}).opacity`)

  return { page, until, opacity }
}

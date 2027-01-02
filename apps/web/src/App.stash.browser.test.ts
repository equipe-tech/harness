import { expect, test } from 'bun:test'

import { button, serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.stash.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox', 'pull-request', 'stash'],
})

const field = (label = 'Message draft') =>
  `document.querySelector('message-field[aria-label="${label}"]')`

const focusedLabel = 'document.activeElement.getAttribute("aria-label")'
const control = 2

const opened = async () => {
  const page = await openPage({
    width: 1280,
    height: 713,
    head: '<script>localStorage.clear()</script>',
  })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const ready = async () => {
    await until(`${field()} !== null`)

    await page.evaluate(`${field()}.focus()`)
  }

  await ready()

  const press = async (key: string, modifiers = 0) => {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers })
  }

  const type = (text: string) => page.cdp('Input.insertText', { text })

  const stash = async (text: string, count: number) => {
    await type(text)

    await press('s', control)

    await until(`${button(`Stash: ${count} draft`)} !== undefined`)
  }

  return { page, until, ready, press, type, stash }
}

test('moves through the stash, deletes onto the next row and restores into the focused composer', async () => {
  const { page, until, press, stash } = await opened()

  await stash('Oldest', 1)

  await stash('Middle', 2)

  await stash('Newest', 3)

  await press('s', control)

  await until(`${focusedLabel} === 'Restore stashed draft: Newest'`)

  await press('ArrowDown')

  await until(`${focusedLabel} === 'Restore stashed draft: Middle'`)

  await press('Backspace', control)

  await until(`${focusedLabel} === 'Restore stashed draft: Oldest'`)

  await press('Escape')

  await until(`document.activeElement === ${field()} && ${button('Stash: 2 drafts')} !== undefined`)

  await press('s', control)

  await until(`${focusedLabel} === 'Restore stashed draft: Newest'`)

  await page.press('Enter')

  await until(`document.activeElement === ${field()} && ${field()}.textContent === 'Newest'`)
})

const pasteNoise = `(async () => {
  const canvas = new OffscreenCanvas(600, 600)
  const context = canvas.getContext('2d')
  const pixels = context.createImageData(600, 600)
  for (let at = 0; at < pixels.data.length; at += 65536) {
    crypto.getRandomValues(pixels.data.subarray(at, at + 65536))
  }
  context.putImageData(pixels, 0, 0)
  const file = new File([await canvas.convertToBlob({ type: 'image/png' })], 'noise.png', { type: 'image/png' })
  const clipboardData = new DataTransfer()
  clipboardData.items.add(file)
  ${field()}.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  return file.size
})()`

const storedLength = `Object.keys(localStorage)
  .filter((key) => key.startsWith('harness/stashed-drafts/'))
  .reduce((total, key) => total + localStorage.getItem(key).length, 0)`

test('shrinks a large image into the stash and restores it after a reload', async () => {
  const { page, until, ready, press } = await opened()

  expect(await page.evaluate<number>(pasteNoise)).toBeGreaterThan(1_000_000)

  await until(`${field()}.querySelector('img') !== null && !${button('Send message')}.disabled`)

  await press('s', control)

  await until(
    `${button('Stash: 1 draft')} !== undefined && ${field()}.querySelector('img') === null`,
  )

  const stored = await page.evaluate<number>(storedLength)

  expect([stored > 10_000, stored < 1_400_000]).toEqual([true, true])

  await page.navigate(await page.evaluate<string>('location.origin'))

  await ready()

  await until(`${button('Stash: 1 draft')} !== undefined`)

  await press('s', control)

  await until(`${field()}.querySelector('img')?.naturalWidth > 0`)

  expect(await page.evaluate<number>(storedLength)).toBe(0)
})

test('shows a draft that another window stashed', async () => {
  const { page, until } = await opened()

  await page.evaluate(`(() => {
    const other = document.createElement('iframe')
    other.src = location.origin
    other.id = 'other'
    document.body.append(other)
  })()`)

  const other = "document.querySelector('#other').contentDocument"

  await until(`${other}?.querySelector('message-field') !== null`)

  await page.evaluate(`(() => {
    const field = ${other}.querySelector('message-field')
    field.focus()
    ${other}.execCommand('insertText', false, 'From the other window')
  })()`)

  await until(`${other}.querySelector('button[aria-label="Send message"]')?.disabled === false`)

  await page.evaluate(`(() => {
    ${other}.querySelector('message-field').dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
  })()`)

  await until(`${button('Stash: 1 draft')} !== undefined`)
})

test('stashes the side chat draft and leaves the draft of its parent alone', async () => {
  const { page, until, press, type } = await opened()

  await type('Parent draft')

  await page.evaluate(`${button('Open the environment panel')}.click()`)

  await until(`${button('Side chats')} !== undefined`)

  await page.evaluate(`${button('Side chats')}.click()`)

  await until(`${button('Why half to even?')} !== undefined`)

  await page.evaluate(`${button('Why half to even?')}.click()`)

  await until(`document.activeElement === ${field('Side chat message')}`)

  await type('Side draft')

  await press('s', control)

  await until(`${button('Stash: 1 draft')} !== undefined`)

  expect(
    await page.evaluate<ReadonlyArray<string>>(
      `[${field()}.textContent, ${field('Side chat message')}.textContent]`,
    ),
  ).toEqual(['Parent draft', ''])
})

import { expect, test } from 'bun:test'

import { waitFor } from './browser.test-utils.ts'
import {
  attachPicture,
  click,
  named,
  openMarkup,
  press,
  startDrawing,
  strokes,
  surface,
} from './image-markup.test-utils.ts'

const white = {
  name: 'shot.png',
  type: 'image/png',
  width: 400,
  height: 240,
  paint: "context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height)",
}

const first = '1'.repeat(64)
const second = '2'.repeat(64)
const finishUpload = "document.dispatchEvent(new Event('finish-upload'))"
const send = named('Send message')
const sentImages = '({ attachmentIds: sent[0].attachmentIds, mentions: sent[0].mentions })'

const mention = (attachmentId: string) => ({
  start: 0,
  end: 8,
  target: { _tag: 'Image', attachmentId },
})

const countColored = (file: string) => `(async () => {
  const { data } = await pixels(${file})
  let red = 0
  let blue = 0
  for (let index = 0; index < data.length; index += 4) {
    const [r, g, b] = data.subarray(index, index + 3)
    if (r > 180 && g < 120 && b < 120) red += 1
    else if (b > 150 && r < 120) blue += 1
  }
  return { red, blue }
})()`

const shownFile = (image: string) =>
  `fetch(document.querySelector('${image}').src).then((response) => response.blob()).then(({ size }) => size === uploads[1].size)`

const buttonNamed = (text: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.ariaLabel ?? node.textContent).startsWith('${text}'))`

const sends = async (page: Bun.WebView) => {
  await waitFor(page, `${send}?.disabled === false`)

  await page.evaluate(`${send}.click()`)

  expect(await waitFor(page, 'sent.length === 1')).toBe(true)
}

test('the marked image replaces the attachment only after its upload and keeps its chip', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await page.cdp('Input.insertText', { text: 'look' })

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  expect(await waitFor(page, `${strokes} === 1`)).toBe(true)

  await page.evaluate(
    "(() => { window.original = document.querySelector('.composer-image img').src; document.activeElement.click() })()",
  )

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)

  expect(
    await page.evaluate("document.querySelector('.composer-image img').src === original"),
  ).toBe(true)

  expect(await page.evaluate(`${named('Draw on shot.png')} !== null`)).toBe(true)

  await page.evaluate(finishUpload)

  expect(await waitFor(page, `!${surface}`)).toBe(true)

  expect(await page.evaluate('document.activeElement.ariaLabel')).toBe('Draw on image')

  await key({ key: 'Escape', virtual: 27 })

  expect(await waitFor(page, "!document.querySelector('.draft-image-dialog')")).toBe(true)

  expect(await page.evaluate(shownFile('.composer-image img'))).toBe(true)

  expect(await page.evaluate(shownFile('.mention-chip img'))).toBe(true)

  await page.evaluate("document.querySelector('message-field').focus()")

  await page.cdp('Input.insertText', { text: '!' })

  expect(
    await waitFor(page, "document.querySelector('message-field').textContent.endsWith('look!')"),
  ).toBe(true)

  for (let step = 0; step < 3; step += 1) {
    await key({ key: 'z', code: 'KeyZ', virtual: 90, command: true })
  }

  expect(
    await waitFor(page, "!document.querySelector('message-field').textContent.includes('look')"),
  ).toBe(true)

  expect(await page.evaluate(shownFile('.mention-chip img'))).toBe(true)

  await sends(page)

  expect(await page.evaluate<unknown>(sentImages)).toEqual({
    attachmentIds: [second],
    mentions: [mention(second)],
  })

  expect(await page.evaluate<number>('uploads.length')).toBe(2)
})

test('a failed save keeps the marks for a retry, and Escape sends the original', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  await waitFor(page, `${strokes} === 1`)

  await page.evaluate('document.activeElement.click()')

  await waitFor(page, 'uploads.length === 2')

  await page.evaluate("document.dispatchEvent(new Event('fail-upload'))")

  expect(await waitFor(page, "document.querySelector('.markup [role=alert]')")).toBe(true)

  expect(await page.evaluate<number>(strokes)).toBe(1)

  await key({ key: 'Escape', virtual: 27 })

  expect(await waitFor(page, `!${surface} && ${named('Draw on image')}`)).toBe(true)

  await key({ key: 'Escape', virtual: 27 })

  await waitFor(page, "!document.querySelector('.draft-image-dialog')")

  await sends(page)

  expect(await page.evaluate<unknown>(sentImages)).toEqual({
    attachmentIds: [first],
    mentions: [mention(first)],
  })
})

test('a drawing canceled during its upload leaves the original when the upload finishes', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  await waitFor(page, `${strokes} === 1`)

  await page.evaluate('document.activeElement.click()')

  await waitFor(page, 'uploads.length === 2')

  await click(page, 'Cancel drawing')

  await waitFor(page, `!${surface}`)

  await page.evaluate(finishUpload)

  await key({ key: 'Escape', virtual: 27 })

  await waitFor(page, "!document.querySelector('.draft-image-dialog')")

  await sends(page)

  expect(await page.evaluate<unknown>(sentImages)).toEqual({
    attachmentIds: [first],
    mentions: [mention(first)],
  })
})

test('a side chat replaces the image in its own draft', async () => {
  const { page } = await openMarkup()

  for (const text of ['Open the environment panel', 'Side chats', 'Why blue?']) {
    expect(await waitFor(page, buttonNamed(text))).toBe(true)

    await page.evaluate(`${buttonNamed(text)}.click()`)
  }

  const field = 'message-field[aria-label="Side chat message"]'

  expect(await waitFor(page, `document.querySelector('${field}')`)).toBe(true)

  await attachPicture(page, white, field)

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  await waitFor(page, `${strokes} === 1`)

  await page.evaluate('document.activeElement.click()')

  await waitFor(page, 'uploads.length === 2')

  await page.evaluate(finishUpload)

  expect(await waitFor(page, `!${surface} && ${named('Draw on image')}`)).toBe(true)

  await click(page, 'Close image')

  await waitFor(page, "!document.querySelector('.draft-image-dialog')")

  const sendSide = 'document.querySelector(\'.side-chat [aria-label="Send message"]\')'

  expect(await waitFor(page, `${sendSide}?.disabled === false`)).toBe(true)

  await page.evaluate(`${sendSide}.click()`)

  expect(await waitFor(page, 'sent.length === 1')).toBe(true)

  expect(await page.evaluate<unknown>('[sent[0].id, sent[0].attachmentIds]')).toEqual([
    'markup-side',
    [second],
  ])
})

test('a question that replaces the composer keeps the drawing and its save', async () => {
  const { page } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  await waitFor(page, `${strokes} === 1`)

  await page.evaluate("document.dispatchEvent(new Event('ask'))")

  expect(await waitFor(page, "!document.querySelector('.composer-image')")).toBe(true)

  expect(await page.evaluate<number>(strokes)).toBe(1)

  await page.evaluate(
    "document.querySelector('.markup-toolbar .button:not(.button-ghost)').click()",
  )

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)

  await page.evaluate(finishUpload)

  expect(await waitFor(page, `!${surface} && ${named('Draw on image')}`)).toBe(true)
})

test('New chat sends the marked image', async () => {
  const { page, key } = await openMarkup('<body data-home>')

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await press(page, [0.2, 0.2], [0.6, 0.6])

  await waitFor(page, `${strokes} === 1`)

  await page.evaluate('document.activeElement.click()')

  await waitFor(page, 'uploads.length === 2')

  await page.evaluate(finishUpload)

  await waitFor(page, `!${surface}`)

  await key({ key: 'Escape', virtual: 27 })

  await waitFor(page, "!document.querySelector('.draft-image-dialog')")

  await sends(page)

  expect(await page.evaluate<unknown>(sentImages)).toEqual({
    attachmentIds: [second],
    mentions: [mention(second)],
  })
})

test('disables drawing when the image fails to load', async () => {
  const { page } = await openMarkup()

  await attachPicture(page, { ...white, type: 'image/gif' })

  await page.evaluate(`(() => {
    window.broken = document.querySelector('[aria-label="Preview shot.png"]')
    broken.click()
  })()`)

  expect(await waitFor(page, `${named('Draw on image')}?.disabled === false`)).toBe(true)

  await page.evaluate("document.querySelector('.zoom-stage img').src = 'blob:missing'")

  expect(await waitFor(page, `${named('Draw on image')}.disabled`)).toBe(true)

  expect(
    await page.evaluate("document.querySelector('.draft-image-dialog [role=alert]') !== null"),
  ).toBe(true)
})

test('Enter saves after the eraser took a stroke following a toolbar click', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await press(page, [0.1, 0.2], [0.5, 0.2])

  await waitFor(page, `${strokes} === 1`)

  await press(page, [0.1, 0.7], [0.5, 0.7])

  await waitFor(page, `${strokes} === 2`)

  await click(page, 'Erase a stroke')

  await waitFor(page, `${surface}.dataset.tool === 'Erase'`)

  await press(page, [0.3, 0.7])

  expect(await waitFor(page, `${strokes} === 1`)).toBe(true)

  expect(await page.evaluate('document.activeElement.textContent')).toBe('Done')

  await key({ key: 'Enter', virtual: 13 })

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)
})

test('undoes and picks tools on layouts without Latin letters and keeps Dvorak mappings', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  const drawStroke = async () => {
    await press(page, [0.2, 0.2], [0.6, 0.2])

    expect(await waitFor(page, `${strokes} === 1`)).toBe(true)
  }

  for (const letter of ['я', 'Я', 'ζ']) {
    await drawStroke()

    await key({ key: letter, code: 'KeyZ', virtual: 90, command: true })

    expect(await waitFor(page, `${strokes} === 0`)).toBe(true)
  }

  await drawStroke()

  await key({ key: ';', code: 'KeyZ', virtual: 186, command: true })

  await key({ key: 'у', code: 'KeyE', virtual: 69 })

  expect(await waitFor(page, `${surface}.dataset.tool === 'Erase'`)).toBe(true)

  expect(await page.evaluate<number>(strokes)).toBe(1)

  await key({ key: 'z', code: 'Slash', virtual: 90, command: true })

  expect(await waitFor(page, `${strokes} === 0`)).toBe(true)
})

test('a color picked while typing a label recolors the preview and the saved image', async () => {
  const { page, key } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  await click(page, 'Green')

  await click(page, 'Add a text label')

  await waitFor(page, `${surface}.dataset.tool === 'Text'`)

  await press(page, [0.2, 0.3])

  expect(await waitFor(page, "document.activeElement.ariaLabel === 'Text label'")).toBe(true)

  await page.cdp('Input.insertText', { text: 'Bug' })

  await click(page, 'Red')

  await page.evaluate(`${named('Text label')}.focus()`)

  await page.cdp('Input.insertText', { text: ' here' })

  await key({ key: 'Enter', virtual: 13 })

  const label = `${surface}.querySelector('text')`

  expect(await waitFor(page, `${label} && !${named('Text label')}`)).toBe(true)

  expect(
    await page.evaluate<unknown>(`[${label}.textContent, ${label}.getAttribute('fill')]`),
  ).toEqual(['Bug here', '#ef4444'])

  await key({ key: 'Enter', virtual: 13 })

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)

  const { red, blue } = await page.evaluate<{ readonly red: number; readonly blue: number }>(
    countColored('uploads[1]'),
  )

  expect(red).toBeGreaterThan(50)

  expect(blue).toBe(0)
})

test('touch and pen draw like the mouse', async () => {
  const { page } = await openMarkup()

  await attachPicture(page, white)

  await startDrawing(page, 'shot.png')

  const [x, y] = await page.evaluate<readonly [number, number]>(`(() => {
    const { left, top } = ${surface}.getBoundingClientRect()
    return [left + 60, top + 60]
  })()`)

  await page.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })

  for (const step of [20, 40, 80]) {
    await page.cdp('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + step, y: y + step }],
    })
  }

  await page.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

  expect(await waitFor(page, `${strokes} === 1`)).toBe(true)

  for (const [type, step] of [
    ['mousePressed', 0],
    ['mouseMoved', 40],
    ['mouseReleased', 80],
  ] as const) {
    await page.cdp('Input.dispatchMouseEvent', {
      type,
      x: x + step,
      y: y + 100,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
      pointerType: 'pen',
    })
  }

  expect(await waitFor(page, `${strokes} === 2`)).toBe(true)
})

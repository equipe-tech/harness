import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.image-markup.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'zoom-viewer', 'image-markup'],
  extraCss: '* { animation: none !important; transition: none !important }',
})

type MarkupPage = { readonly page: Bun.WebView; readonly key: (press: KeyPress) => Promise<void> }

type KeyPress = {
  readonly key: string
  readonly code?: string
  readonly virtual?: number
  readonly command?: boolean
}

export const named = (label: string) => `document.querySelector('[aria-label="${label}"]')`

export const surface = "document.querySelector('.markup-surface')"

export const strokes = `${surface}.querySelectorAll(':scope > path').length`

const readCanvas = `window.pixels = async (file) => {
  const bitmap = await createImageBitmap(file)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  context.drawImage(bitmap, 0, 0)
  return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data }
}`

const mac = process.platform === 'darwin'

export const openMarkup = async (body = '<body>'): Promise<MarkupPage> => {
  const page = await openPage({ width: 1280, height: 713, body })

  await waitFor(page, "document.querySelector('[data-image-drop] message-field')", 30_000)

  await page.evaluate(`(() => {
    window.uploads = []
    window.sent = []
    document.addEventListener('upload', ({ detail }) => uploads.push(detail))
    document.addEventListener('sent', ({ detail }) => sent.push(detail))
    ${readCanvas}
  })()`)

  const key = async ({ key: name, code = '', virtual = 0, command = false }: KeyPress) => {
    const event = {
      key: name,
      code,
      windowsVirtualKeyCode: virtual,
      modifiers: command ? (mac ? 4 : 2) : 0,
    }

    await page.cdp('Input.dispatchKeyEvent', {
      type: name === 'Enter' ? 'keyDown' : 'rawKeyDown',
      ...event,
      ...(name === 'Enter' && { text: '\r' }),
    })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }

  return { page, key }
}

type Picture = {
  readonly name: string
  readonly type: string
  readonly width: number
  readonly height: number
  readonly paint: string
}

export const attachPicture = async (
  page: Bun.WebView,
  picture: Picture,
  composer = '[data-image-drop] message-field',
) => {
  const { name, type, width, height, paint } = picture

  await page.evaluate(`(async () => {
    const canvas = new OffscreenCanvas(${width}, ${height})
    const context = canvas.getContext('2d')
    ${paint}
    const blob = await canvas.convertToBlob({ type: '${type}' })
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File([blob], '${name}', { type: '${type}' }))
    document.querySelector('${composer}').dispatchEvent(
      new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true })
    )
  })()`)

  await waitFor(page, 'uploads.length === 1')

  await page.evaluate("document.dispatchEvent(new Event('finish-upload'))")

  await waitFor(page, "document.querySelector('.composer-image[aria-busy=false]')")
}

export const click = async (page: Bun.WebView, label: string) => {
  await page.evaluate(`${named(label)}.click()`)
}

export const startDrawing = async (page: Bun.WebView, name: string) => {
  await click(page, `Preview ${name}`)

  await waitFor(page, `${named('Draw on image')}?.disabled === false`)

  await click(page, 'Draw on image')

  return waitFor(page, surface)
}

type Box = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const boxOf = (page: Bun.WebView) =>
  page.evaluate<Box>(`(() => {
    const { x, y, width, height } = ${surface}.getBoundingClientRect()
    return { x, y, width, height }
  })()`)

export const press = async (
  page: Bun.WebView,
  from: readonly [number, number],
  to: readonly [number, number] = from,
) => {
  const box = await boxOf(page)

  const mouse = (type: string, [x, y]: readonly [number, number]) =>
    page.cdp('Input.dispatchMouseEvent', {
      type,
      x: box.x + x * box.width,
      y: box.y + y * box.height,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
    })

  await mouse('mousePressed', from)

  await mouse('mouseMoved', [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2])

  await mouse('mouseMoved', to)

  await mouse('mouseReleased', to)
}

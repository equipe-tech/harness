import { Effect } from 'effect'

import { Mark } from './image-markup.ts'
import { FlattenMarkup } from './markup-export.ts'

const line = (width: number, y: number) =>
  Mark.Draw({
    id: 0,
    color: '#ef4444',
    width: 8,
    path: `M 0 ${y} L ${width} ${y}`,
    bounds: { x: 0, y, width, height: 8 },
  })

const rotated = (jpeg: Uint8Array) => {
  const orientation = [
    0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12,
    0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
  ]

  return new Uint8Array([...jpeg.subarray(0, 2), ...orientation, ...jpeg.subarray(2)])
}

const painted = async (
  width: number,
  height: number,
  type: string,
  paint: (context: OffscreenCanvasRenderingContext2D) => void,
) => {
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d')

  if (context !== null) {
    paint(context)
  }

  return new Uint8Array(await (await canvas.convertToBlob({ type })).arrayBuffer())
}

const noise = (context: OffscreenCanvasRenderingContext2D) => {
  const { width, height } = context.canvas
  const image = context.createImageData(width, height)

  for (let start = 0; start < image.data.length; start += 65_536) {
    crypto.getRandomValues(image.data.subarray(start, start + 65_536))
  }

  context.putImageData(image, 0, 0)
}

const sources = {
  rotated: async () =>
    new File(
      [
        rotated(
          await painted(300, 200, 'image/jpeg', (context) => {
            context.fillStyle = '#ffffff'

            context.fillRect(0, 0, 300, 200)
          }),
        ),
      ],
      'photo.jpg',
      { type: 'image/jpeg' },
    ),
  transparent: async () =>
    new File([await painted(200, 200, 'image/png', () => undefined)], 'mark.png', {
      type: 'image/png',
    }),
  oversized: async () =>
    new File([await painted(1800, 1200, 'image/png', noise)], 'noise.png', { type: 'image/png' }),
  broken: async () => new File(['broken'], 'broken.png', { type: 'image/png' }),
}

const shownSize = async (file: File) => {
  const image = new Image()

  image.src = URL.createObjectURL(file)

  await image.decode().catch(() => undefined)

  return { width: image.naturalWidth || 1, height: image.naturalHeight || 1 }
}

const exported = async (name: keyof typeof sources) => {
  const file = await sources[name]()

  const size = await shownSize(file)

  const marked = await Effect.runPromise(
    FlattenMarkup.make({ file, marks: [line(size.width, 20)], size }).effect.pipe(Effect.scoped),
  )

  if (marked === null) {
    return null
  }

  const bitmap = await createImageBitmap(marked)

  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')

  context?.drawImage(bitmap, 0, 0)

  const scale = bitmap.width / size.width

  const pixel = (x: number, y: number) => [
    ...(context?.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data ?? []),
  ]

  return {
    name: marked.name,
    type: marked.type,
    bytes: marked.size,
    shown: size,
    size: { width: bitmap.width, height: bitmap.height },
    marked: pixel(size.width / 2, 20),
    untouched: pixel(size.width / 2, size.height - 10),
  }
}

Object.assign(window, { exported })

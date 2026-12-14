import { Hex } from 'effect/encoding'

export const byte = (color: string, offset: number) =>
  Number.parseInt(color.slice(offset, offset + 2), 16)

export const mix = (from: string, to: string, amount: number) => {
  const channel = (offset: number) => {
    const start = byte(from, offset)
    const end = byte(to, offset)

    return Math.round(start + (end - start) * amount)
  }

  return `#${Hex.encode(new Uint8Array([channel(1), channel(3), channel(5)]))}`
}

export const luminance = (color: string) => {
  const linear = (offset: number) => {
    const channel = byte(color, offset) / 255

    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }

  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5)
}

export const contrastRatio = (foreground: string, background: string) => {
  const a = luminance(foreground) + 0.05
  const b = luminance(background) + 0.05

  return Math.max(a, b) / Math.min(a, b)
}

export const strongestInk = (background: string) =>
  luminance(background) + 0.05 > Math.sqrt(0.05 * 1.05) ? '#000000' : '#ffffff'

export const readable = (color: string, background: string, minimum = 4.5) => {
  const ink = strongestInk(background)
  let candidate = color

  for (let step = 1; step <= 10; step += 1) {
    if (contrastRatio(candidate, background) >= minimum) {
      return candidate
    }

    candidate = mix(color, ink, step / 10)
  }

  return candidate
}

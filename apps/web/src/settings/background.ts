import { Effect, Schema } from 'effect'

export const BackgroundEffect = Schema.Literals(['None', 'Grain', 'Vignette', 'Dither'])

export type BackgroundEffect = typeof BackgroundEffect.Type

const range = (minimum: number, maximum: number) =>
  Schema.Number.check(Schema.isBetween({ minimum, maximum }))

const rangeOr = (minimum: number, maximum: number, fallback: number) =>
  range(minimum, maximum).pipe(Schema.withDecodingDefaultKey(Effect.succeed(fallback)))

export const backgroundLevels = {
  brightness: { label: 'Brightness', min: 0, max: 200, unit: '%' },
  blur: { label: 'Blur', min: 0, max: 40, unit: 'px' },
  imageOpacity: { label: 'Image opacity', min: 0, max: 100, unit: '%' },
  bottomFade: { label: 'Bottom fade', min: 0, max: 100, unit: '%' },
  overlayOpacity: { label: 'Overlay opacity', min: 0, max: 100, unit: '%' },
  inputOpacity: { label: 'Input opacity', min: 0, max: 100, unit: '%' },
} as const

export type BackgroundLevel = keyof typeof backgroundLevels

export const backgroundFraming = {
  zoom: { label: 'Zoom', min: 100, max: 300, unit: '%' },
  focusX: { label: 'Horizontal position', min: 0, max: 100, unit: '%' },
  focusY: { label: 'Vertical position', min: 0, max: 100, unit: '%' },
} as const

export type BackgroundFraming = keyof typeof backgroundFraming

export const ditherLevels = {
  ditherSize: { label: 'Dither size', min: 1, max: 8, unit: '' },
  ditherStrength: { label: 'Dither strength', min: 0, max: 100, unit: '%' },
  ditherContrast: { label: 'Dither contrast', min: 0, max: 100, unit: '%' },
} as const

export type DitherLevel = keyof typeof ditherLevels

export const ditherLevelOrder: ReadonlyArray<DitherLevel> = [
  'ditherSize',
  'ditherStrength',
  'ditherContrast',
]

export const Background = Schema.Struct({
  effect: BackgroundEffect,
  brightness: range(0, 200),
  blur: range(0, 40),
  imageOpacity: range(0, 100),
  bottomFade: range(0, 100),
  overlayOpacity: range(0, 100),
  inputOpacity: range(0, 100),
  zoom: range(100, 300),
  focusX: range(0, 100),
  focusY: range(0, 100),
  ditherSize: rangeOr(1, 8, 2),
  ditherStrength: rangeOr(0, 100, 100),
  ditherContrast: rangeOr(0, 100, 55),
})

export type Background = typeof Background.Type

export const defaultBackground: Background = {
  effect: 'None',
  brightness: 100,
  blur: 0,
  imageOpacity: 100,
  bottomFade: 100,
  overlayOpacity: 0,
  inputOpacity: 100,
  zoom: 100,
  focusX: 50,
  focusY: 50,
  ditherSize: 2,
  ditherStrength: 100,
  ditherContrast: 55,
}

export const backgroundLevelOrder: ReadonlyArray<BackgroundLevel> = [
  'brightness',
  'blur',
  'imageOpacity',
  'bottomFade',
  'overlayOpacity',
  'inputOpacity',
]

export const backgroundFramingOrder: ReadonlyArray<BackgroundFraming> = ['zoom', 'focusX', 'focusY']

export const backgroundVariables = (background: Background) => ({
  '--backdrop-brightness': `${background.brightness / 100}`,
  '--backdrop-blur': `${background.blur}px`,
  '--backdrop-image-opacity': `${background.imageOpacity / 100}`,
  '--backdrop-fade': `${background.bottomFade}%`,
  '--backdrop-overlay-opacity': `${background.overlayOpacity / 100}`,
  '--backdrop-input-opacity': `${background.inputOpacity}%`,
  '--backdrop-zoom': `${background.zoom / 100}`,
  '--backdrop-focus': `${background.focusX}% ${background.focusY}%`,
})

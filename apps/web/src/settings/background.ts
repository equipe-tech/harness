import { Effect, Schema } from 'effect'

export const BackgroundEffect = Schema.Literals(['None', 'Grain', 'Vignette', 'Dither'])

export type BackgroundEffect = typeof BackgroundEffect.Type

type Range = { readonly min: number; readonly max: number }

const range = ({ min, max }: Range) =>
  Schema.Number.check(Schema.isBetween({ minimum: min, maximum: max }))

const rangeOr = (level: Range, fallback: number) =>
  range(level).pipe(Schema.withDecodingDefaultKey(Effect.succeed(fallback)))

export const backgroundLevels = {
  brightness: { label: 'Brightness', min: 0, max: 200, unit: '%' },
  blur: { label: 'Blur', min: 0, max: 40, unit: 'px' },
  imageOpacity: { label: 'Image opacity', min: 0, max: 100, unit: '%' },
  bottomFade: { label: 'Bottom fade', min: 0, max: 100, unit: '%' },
  overlayOpacity: { label: 'Overlay opacity', min: 0, max: 100, unit: '%' },
  inputOpacity: { label: 'Input opacity', min: 0, max: 100, unit: '%' },
} as const

export const backgroundFraming = {
  zoom: { label: 'Zoom', min: 100, max: 300, unit: '%' },
  focusX: { label: 'Horizontal position', min: 0, max: 100, unit: '%' },
  focusY: { label: 'Vertical position', min: 0, max: 100, unit: '%' },
} as const

export const ditherLevels = {
  ditherSize: { label: 'Dither size', min: 1, max: 8, unit: '' },
  ditherStrength: { label: 'Dither strength', min: 0, max: 100, unit: '%' },
  ditherContrast: { label: 'Dither contrast', min: 0, max: 100, unit: '%' },
} as const

export const Background = Schema.Struct({
  effect: BackgroundEffect,
  brightness: range(backgroundLevels.brightness),
  blur: range(backgroundLevels.blur),
  imageOpacity: range(backgroundLevels.imageOpacity),
  bottomFade: range(backgroundLevels.bottomFade),
  overlayOpacity: range(backgroundLevels.overlayOpacity),
  inputOpacity: range(backgroundLevels.inputOpacity),
  zoom: range(backgroundFraming.zoom),
  focusX: range(backgroundFraming.focusX),
  focusY: range(backgroundFraming.focusY),
  ditherSize: rangeOr(ditherLevels.ditherSize, 2),
  ditherStrength: rangeOr(ditherLevels.ditherStrength, 100),
  ditherContrast: rangeOr(ditherLevels.ditherContrast, 55),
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

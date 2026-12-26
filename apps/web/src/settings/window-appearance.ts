import { Schema } from 'effect'

export const ReduceMotion = Schema.Literals(['System', 'On', 'Off'])

export const opacityRange = { label: 'Window opacity', min: 40, max: 100, unit: '%' }

export const WindowOpacity = Schema.Int.check(
  Schema.isBetween({ minimum: opacityRange.min, maximum: opacityRange.max }),
)

export const systemMotion = '(prefers-reduced-motion: reduce)'

export const reducedMotion = (root: HTMLElement) => {
  const choice = root.dataset['motion']

  return choice === 'On' || (choice !== 'Off' && matchMedia(systemMotion).matches)
}

export const systemDark = '(prefers-color-scheme: dark)'

export const applyWindow = (root: HTMLElement) => {
  const theme = root.dataset['theme']
  const dark = theme === 'dark' || (theme === 'system' && matchMedia(systemDark).matches)

  root.toggleAttribute('data-reduced-motion', reducedMotion(root))

  root.toggleAttribute(
    'data-glass',
    dark && root.style.getPropertyValue('--window-opacity') !== '100%',
  )
}

export const nativeGlass = () =>
  typeof navigator !== 'undefined' && navigator.userAgent.includes('HarnessGlass')

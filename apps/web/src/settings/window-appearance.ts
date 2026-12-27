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

export const darkAppearance = (root: HTMLElement) => {
  const theme = root.dataset['theme']

  return theme === 'dark' || (theme !== 'light' && matchMedia(systemDark).matches)
}

export const glassEnabled = (theme: string, windowOpacity: number, dark: boolean) =>
  windowOpacity < 100 && (theme === 'dark' || (theme === 'system' && dark))

export const applyWindow = (root: HTMLElement) => {
  const theme = root.dataset['theme'] ?? ''
  const opacity = Number.parseFloat(root.style.getPropertyValue('--window-opacity'))

  root.toggleAttribute('data-reduced-motion', reducedMotion(root))

  root.toggleAttribute('data-glass', glassEnabled(theme, opacity, matchMedia(systemDark).matches))
}

export const nativeGlass = () =>
  typeof navigator !== 'undefined' && navigator.userAgent.includes('HarnessGlass')

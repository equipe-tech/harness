export const focused = (tag: string, text: string) =>
  `document.activeElement.localName === '${tag}' && document.activeElement.textContent === '${text}'`

export const painted = (selector: string) =>
  `document.querySelector('${selector}')?.style.getPropertyValue('--backdrop-image')`

export const glass = (on: boolean) =>
  `document.documentElement.toggleAttribute('data-glass', ${on})`

export const field = (label: string) =>
  `document.querySelector('message-field[aria-label="${label}"]')`

export const button = (label: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent).startsWith('${label}'))`

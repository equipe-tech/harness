import { isElement } from './reference-drag.ts'
import { openWebLink } from './web-links.ts'

export const attachComposerLinks = (
  node: HTMLElement,
  signal: AbortSignal,
  composing: () => boolean,
) => {
  const document = node.ownerDocument
  const apple = /mac|iphone|ipad/iu.test(navigator.userAgent)

  const modified = (event: MouseEvent | KeyboardEvent) =>
    !event.altKey && !event.shiftKey && (event.metaKey || (!apple && event.ctrlKey))

  const showModifier = (event: MouseEvent | KeyboardEvent) =>
    node.toggleAttribute('data-follow-link', modified(event))

  const clearModifier = () => node.removeAttribute('data-follow-link')

  const follow = (event: MouseEvent) => {
    const link = event.target

    if (
      event.button !== 0 ||
      !modified(event) ||
      composing() ||
      !isElement(link) ||
      !link.classList.contains('composer-link')
    ) {
      return
    }

    event.preventDefault()

    if (event.type === 'click') {
      clearModifier()

      openWebLink(link.textContent)
    }
  }

  node.addEventListener('mousedown', follow, { signal })

  node.addEventListener('click', follow, { signal })

  node.addEventListener('mouseover', showModifier, { signal })

  document.addEventListener('keydown', showModifier, { signal })

  document.addEventListener('keyup', showModifier, { signal })

  document.defaultView?.addEventListener('blur', clearModifier, { signal })
}

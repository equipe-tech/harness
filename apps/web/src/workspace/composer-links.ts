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

  let pressed: Element | undefined

  const cancel = () => {
    pressed = undefined
  }

  const linkAt = (event: MouseEvent) => {
    const link = event.target

    return event.button === 0 &&
      modified(event) &&
      !composing() &&
      isElement(link) &&
      link.classList.contains('composer-link')
      ? link
      : undefined
  }

  const press = (event: MouseEvent) => {
    pressed = linkAt(event)

    if (pressed) {
      event.preventDefault()
    }
  }

  const follow = (event: MouseEvent) => {
    const link = pressed

    cancel()

    if (link && link === linkAt(event)) {
      event.preventDefault()

      openWebLink(link.textContent, 'harness-composer')
    }
  }

  node.addEventListener('mousedown', press, { signal })

  node.addEventListener('pointercancel', cancel, { signal })

  document.addEventListener(
    'mouseup',
    (event) => {
      if (event.target !== pressed) {
        cancel()
      }
    },
    { signal },
  )

  node.addEventListener('click', follow, { signal })

  node.addEventListener('mouseover', showModifier, { signal })

  document.addEventListener('keydown', showModifier, { signal })

  document.addEventListener('keyup', showModifier, { signal })

  document.defaultView?.addEventListener(
    'blur',
    () => {
      cancel()

      node.removeAttribute('data-follow-link')
    },
    { signal },
  )
}

import { citationCommentLimit } from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { buttonClass } from '#components/Button'

import { commentChanged, leftComment } from './citation-comment-draft.ts'
import { commentPlace } from './citation-comment-place.ts'
import { trackCommentSource } from './citation-comment-source.ts'
import type { CommentSource } from './citation-comment-source.ts'
import { isElement } from './reference-drag.ts'

type CommentEditor = {
  readonly document: Document
  readonly citation: AssistantCitation
  readonly passage: CommentSource | undefined
  readonly field: Element
  readonly pencil: () => DOMRect | undefined
  readonly save: (comment: string, focused: boolean) => boolean
  readonly send: () => void
  readonly cancel: () => void
  readonly focusComposer: () => void
  readonly closed: () => void
}

const anchorsInCss =
  typeof CSS !== 'undefined' && 'supports' in CSS && CSS.supports('top', 'anchor(top)')

let openedComments = 0

const anchorPopup = (popup: HTMLElement, source: HTMLElement | undefined, top: number) => {
  const name = popup.style.getPropertyValue('position-anchor')

  if (source === undefined || !anchorsInCss) {
    popup.style.top = `${top}px`

    return
  }

  const measured = `${source.getBoundingClientRect().top}px`

  source.style.setProperty('anchor-name', name)

  popup.style.top = `calc(anchor(top, ${measured}) - ${measured} + ${top}px)`
}

const releaseAnchor = (popup: HTMLElement, source: HTMLElement | undefined) => {
  const name = popup.style.getPropertyValue('position-anchor')

  if (source !== undefined && source.style.getPropertyValue('anchor-name') === name) {
    source.style.removeProperty('anchor-name')
  }
}

const saveOffset = (popup: HTMLElement, save: HTMLElement) => {
  const button = save.getBoundingClientRect()
  const bounds = popup.getBoundingClientRect()

  return {
    x: bounds.right - button.left - button.width / 2,
    y: bounds.bottom - button.top - button.height / 2,
  }
}

const limitNotice = `Comments can contain up to ${citationCommentLimit.toLocaleString('en-US')} characters.`

const isApple = () => /mac|iphone|ipad/iu.test(navigator.userAgent)

const control = (
  document: Document,
  label: string,
  look: Parameters<typeof buttonClass>[0],
  clicked: () => void,
) => {
  const button = document.createElement('button')

  button.type = 'button'

  button.className = buttonClass({ size: 'xs', ...look })

  button.textContent = label

  button.addEventListener('click', clicked)

  return button
}

const withKeys = (button: HTMLButtonElement, keys: string) => {
  const hint = button.ownerDocument.createElement('span')

  hint.className = 'citation-keys'

  hint.textContent = keys

  hint.setAttribute('aria-hidden', 'true')

  button.append(' ', hint)

  return button
}

const isPlainEscape = (event: KeyboardEvent) =>
  !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey

const submitsComment = (event: KeyboardEvent) =>
  event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing

const commentField = (document: Document, comment: string) => {
  const field = document.createElement('textarea')

  field.className = 'citation-comment-field'

  field.rows = 2

  field.dir = 'auto'

  field.value = comment

  field.placeholder = 'Add an optional comment...'

  field.setAttribute('aria-label', 'Comment on selected text')

  return field
}

const popupShell = (document: Document) => {
  const popup = document.createElement('div')

  popup.className = 'menu citation-comment'

  popup.popover = 'manual'

  openedComments += 1

  popup.style.setProperty('position-anchor', `--citation-comment-${openedComments}`)

  popup.setAttribute('role', 'dialog')

  popup.setAttribute('aria-label', 'Edit citation comment')

  return popup
}

export const openCitationComment = (editor: CommentEditor) => {
  const { document, citation } = editor
  const view = document.defaultView
  const listening = new AbortController()
  const { signal } = listening
  const popup = popupShell(document)
  const field = commentField(document, citation.comment ?? '')
  const notice = document.createElement('p')
  const actions = document.createElement('div')
  let confirming = false
  let saveAt: ReturnType<typeof saveOffset> | undefined

  const close = () => {
    if (signal.aborted) {
      return false
    }

    listening.abort()

    releaseAnchor(popup, editor.passage?.source)

    popup.remove()

    editor.closed()

    return true
  }

  const place = () => {
    const { quote, timeline, passage } = located()
    const anchor = passage?.box ?? editor.pencil()

    if (anchor === undefined || view === null) {
      return
    }

    popup.style.removeProperty('--available-height')

    if (save.isConnected) {
      saveAt = saveOffset(popup, save)
    }

    const { width, height } = popup.getBoundingClientRect()
    const attached = passage?.clickedAt ? 'Click' : 'Passage'

    const { left, top, maxHeight } = commentPlace({
      attached: passage ? attached : 'Pencil',
      anchor,
      quote,
      timeline,
      save: saveAt,
      popup: { width, height },
      view: { width: view.innerWidth, height: view.innerHeight },
    })

    popup.style.setProperty('--available-height', `${maxHeight}px`)

    popup.style.left = `${left}px`

    anchorPopup(popup, passage?.source, top)
  }

  const located = trackCommentSource({
    document,
    citation,
    passage: editor.passage,
    moved: place,
    signal,
  })

  const submit = (sends: boolean) => {
    if (field.value.length > citationCommentLimit || !editor.save(field.value, true)) {
      return
    }

    close()

    editor.focusComposer()

    if (sends) {
      editor.send()
    }
  }

  const discard = () => {
    close()

    editor.cancel()

    editor.focusComposer()
  }

  const keepEditing = () => {
    confirming = false

    render()

    field.focus()
  }

  const keep = control(document, 'Keep editing', {}, keepEditing)

  const cancel = () => {
    if (!commentChanged(field.value, citation.comment)) {
      discard()

      return
    }

    confirming = true

    render()

    keep.focus()
  }

  const cancelButton = control(document, 'Cancel', { variant: 'ghost' }, cancel)

  cancelButton.tabIndex = -1

  const save = withKeys(
    control(document, 'Save', {}, () => submit(false)),
    '↵',
  )

  const send = withKeys(
    control(document, 'Send', { variant: 'secondary' }, () => submit(true)),
    isApple() ? '⌘↵' : 'Ctrl+↵',
  )

  save.dataset['citationSave'] = ''

  const question = [control(document, 'Discard', { variant: 'destructive' }, discard), keep]
  const choices = [cancelButton, save, send]

  const render = () => {
    const long = field.value.length > citationCommentLimit

    notice.textContent = confirming ? 'Discard your comment?' : long ? limitNotice : ''

    notice.hidden = notice.textContent === ''

    field.setAttribute('aria-invalid', `${long}`)

    save.disabled = long

    send.disabled = long

    actions.replaceChildren(...(confirming ? question : choices))
  }

  const left = (focused: boolean) => {
    const outcome = leftComment(field.value, citation.comment)

    if (outcome !== 'KeepOpen' && (outcome === 'Close' || editor.save(field.value, focused))) {
      close()
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation()

    if (event.isComposing) {
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()

      if (isPlainEscape(event)) {
        if (confirming) {
          keepEditing()
        } else {
          cancel()
        }
      }
    } else if (event.target === field && submitsComment(event)) {
      event.preventDefault()

      if (!event.repeat) {
        submit(event.metaKey || event.ctrlKey)
      }
    }
  }

  const isOutside = (target: EventTarget | null) => isElement(target) && !popup.contains(target)

  notice.setAttribute('role', 'status')

  actions.className = 'citation-comment-actions'

  popup.append(field, notice, actions)

  document.body.append(popup)

  popup.showPopover()

  popup.addEventListener('keydown', onKeyDown, { signal })

  field.addEventListener(
    'input',
    () => {
      confirming = false

      render()
    },
    { signal },
  )

  document.addEventListener(
    'pointerdown',
    ({ target }) => {
      if (isOutside(target)) {
        left(false)
      }
    },
    { capture: true, signal },
  )

  popup.addEventListener(
    'focusout',
    ({ relatedTarget }) => {
      if (isOutside(relatedTarget)) {
        left(false)
      }
    },
    { signal },
  )

  field.addEventListener(
    'pointerdown',
    () => {
      if (confirming) {
        confirming = false

        render()
      }
    },
    { signal },
  )

  const resizes = new ResizeObserver(place)

  resizes.observe(popup)

  resizes.observe(editor.field)

  signal.addEventListener('abort', () => resizes.disconnect())

  view?.addEventListener('resize', place, { signal })

  document.addEventListener('scroll', place, { capture: true, passive: true, signal })

  render()

  place()

  field.focus({ preventScroll: true })

  field.setSelectionRange(field.value.length, field.value.length)

  field.scrollTop = field.scrollHeight

  return { left, close }
}

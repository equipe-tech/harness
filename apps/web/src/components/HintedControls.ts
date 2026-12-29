import { Effect, Equal, Queue, Schema, Stream } from 'effect'
import { UiSchema } from 'effect/ui'

export const ControlHint = Schema.Struct({
  anchor: Schema.String,
  text: Schema.String,
  keys: Schema.Array(Schema.String),
  disabled: Schema.Boolean,
})

type ControlHint = typeof ControlHint.Type

export const controlSignals = {
  HoveredControl: { hint: ControlHint },
  FocusedControl: { hint: ControlHint },
  LeftControl: {},
  DismissedTooltip: {},
}

const ControlSignal = UiSchema.TaggedEnum(controlSignals)

type ControlSignal = typeof ControlSignal.Type

type HeldControl = {
  readonly control: HTMLElement
  readonly source: 'Pointer' | 'Focus'
  readonly hint: ControlHint | null
}

const hintAttributes = [
  'data-hint',
  'aria-label',
  'aria-keyshortcuts',
  'aria-disabled',
  'disabled',
  'data-popup-open',
]

const hinted = '[data-hint], .button-icon[aria-label]'

const movesFocus = /^(?:Tab|Arrow|Home|End)/u

let namedAnchors = 0

const namedAnchor = (control: HTMLElement) => {
  if (control.id === '') {
    namedAnchors += 1

    control.id = `hinted-control-${namedAnchors}`
  }

  return control.id
}

const shortcutKeys = (control: HTMLElement) => {
  const shortcuts = control.getAttribute('aria-keyshortcuts')?.split(' ') ?? []
  const modifier = /mac|iphone|ipad/iu.test(navigator.userAgent) ? 'Meta+' : 'Control+'
  const shortcut = shortcuts.find((keys) => keys.startsWith(modifier)) ?? shortcuts[0]

  return shortcut?.split('+') ?? []
}

const hintOf = (control: HTMLElement): ControlHint | null => {
  const text = control.dataset['hint'] ?? control.ariaLabel ?? ''
  const keys = shortcutKeys(control)
  const repeatsLabel = keys.length === 0 && control.innerText.trim() === text

  return text === '' || repeatsLabel || 'popupOpen' in control.dataset
    ? null
    : {
        anchor: namedAnchor(control),
        text,
        keys,
        disabled: control.matches(':disabled, [aria-disabled="true"]'),
      }
}

const watchControls = (emit: (signal: ControlSignal) => void, signal: AbortSignal) => {
  const options = { capture: true, passive: true, signal }
  const isMarkup = Schema.is(Schema.instanceOf(Element))

  const controlAt = (target: EventTarget | null) =>
    isMarkup(target) ? target.closest<HTMLElement>(hinted) : null

  const inTooltip = (target: EventTarget | null) =>
    isMarkup(target) && target.closest('.control-tooltip') !== null

  let held: HeldControl | null = null
  let movingFocus = false

  const release = (source: HeldControl['source']) => {
    if (held?.source === source) {
      removals.disconnect()

      changes.disconnect()

      held = null

      emit(ControlSignal.LeftControl())
    }
  }

  const removals = new ResizeObserver(() => {
    if (held?.control.getClientRects().length === 0) {
      release(held.source)
    }
  })

  const present = ({ control, source }: Omit<HeldControl, 'hint'>) => {
    const hint = hintOf(control)

    held = { control, source, hint }

    if (hint === null) {
      emit(ControlSignal.LeftControl())
    } else {
      emit(
        source === 'Pointer'
          ? ControlSignal.HoveredControl({ hint })
          : ControlSignal.FocusedControl({ hint }),
      )
    }
  }

  const changes = new MutationObserver(() => {
    if (held && !Equal.equals(held.hint, hintOf(held.control))) {
      present(held)
    }
  })

  const hold = (next: Omit<HeldControl, 'hint'>) => {
    removals.disconnect()

    changes.disconnect()

    present(next)

    removals.observe(next.control)

    changes.observe(next.control, {
      attributeFilter: hintAttributes,
      characterData: true,
      childList: true,
      subtree: true,
    })
  }

  const dismiss = () => {
    if (held) {
      changes.disconnect()

      emit(ControlSignal.DismissedTooltip())
    }
  }

  const hover = ({ target, pointerType, buttons }: PointerEvent) => {
    const control = controlAt(target)
    const hovering = held?.source === 'Pointer' && held.control === control

    if (pointerType === 'touch' || buttons !== 0 || hovering || inTooltip(target)) {
      return
    }

    if (control) {
      hold({ control, source: 'Pointer' })
    } else {
      release('Pointer')
    }
  }

  document.addEventListener('pointerover', hover, options)

  document.addEventListener('pointerup', hover, options)

  document.addEventListener(
    'pointerout',
    ({ relatedTarget }) => {
      if (relatedTarget === null) {
        release('Pointer')
      }
    },
    options,
  )

  document.addEventListener(
    'focusin',
    ({ target }) => {
      const control = controlAt(target)

      if (movingFocus && control) {
        hold({ control, source: 'Focus' })
      }
    },
    options,
  )

  document.addEventListener('focusout', () => release('Focus'), options)

  document.addEventListener(
    'pointerdown',
    () => {
      movingFocus = false

      dismiss()
    },
    options,
  )

  document.addEventListener(
    'keydown',
    ({ key }) => {
      movingFocus = movesFocus.test(key)

      dismiss()
    },
    options,
  )

  signal.addEventListener('abort', () => {
    removals.disconnect()

    changes.disconnect()
  })
}

export const hintedControls = Stream.suspend(() =>
  typeof document === 'undefined'
    ? Stream.empty
    : Stream.callback<ControlSignal>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const controller = new AbortController()

            watchControls((message) => Queue.offerUnsafe(queue, message), controller.signal)

            return controller
          }),
          (controller) => Effect.sync(() => controller.abort()),
        ),
      ),
)

import { InputId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { Command, Component } from 'effect/ui'

import { reducedMotion } from '../settings/window-appearance.ts'

const glideTime = 560
const glideCurve = 'cubic-bezier(0.32, 0.72, 0, 1)'
const timeline = ':is(.sheet, .new-chat-sheet) > .timeline'
const composer = ':is(.sheet, .new-chat-sheet) > .composer-area > .composer'

const firstLine = (element: Element) => {
  const range = document.createRange()

  range.selectNodeContents(element)

  return range.getClientRects()[0]
}

const shift = (from: DOMRect, to: DOMRect, edge: 'top' | 'bottom') =>
  `translate(${from.left - to.left}px, ${from[edge] - to[edge]}px)`

const departure = () => {
  const chat = document.querySelector('.new-chat')
  const centered = chat?.querySelector('.composer')
  const raised = centered?.querySelector('.composer-raised')
  const field = raised?.querySelector('.message-field')

  return chat && centered && raised && field
    ? {
        composer: centered.getBoundingClientRect(),
        raised: raised.getBoundingClientRect().height,
        text: firstLine(field),
        greeting: chat.querySelector('.new-chat-greeting'),
      }
    : undefined
}

type Departure = NonNullable<ReturnType<typeof departure>>

type Motion = {
  readonly selector: string
  readonly frames: (element: Element, from: Departure) => Array<Keyframe>
  readonly timing?: KeyframeAnimationOptions
}

const appear = (): Array<Keyframe> => [{ opacity: 0 }, {}]
const dim = (): Array<Keyframe> => [{ opacity: 1 }, {}]

const motions: ReadonlyArray<Motion> = [
  {
    selector: composer,
    frames: (docked, from) => [
      { transform: shift(from.composer, docked.getBoundingClientRect(), 'bottom') },
      { transform: 'none' },
    ],
  },
  {
    selector: `${composer} .message-field`,
    frames: (field, from) => {
      const { height } = field.getBoundingClientRect()
      const raised = field.closest('.composer-raised')?.getBoundingClientRect().height ?? 0

      return [
        { minHeight: `${height + Math.max(0, from.raised - raised)}px` },
        { minHeight: `${height}px` },
      ]
    },
  },
  {
    selector: `${composer} .message-field[data-empty]`,
    frames: appear,
    timing: { pseudoElement: '::before', delay: 160, duration: 320 },
  },
  { selector: `${composer} .composer-row`, frames: dim },
  { selector: `${composer} .composer-context`, frames: dim },
  { selector: timeline, frames: () => [{ zIndex: 2 }, { zIndex: 2 }] },
  {
    selector: `${timeline} :is(.message-pending, .message-user)`,
    frames: (bubble, { text }) => {
      const target = firstLine(bubble)

      return text && target
        ? [
            {
              transform: shift(text, target, 'top'),
              backgroundColor: 'transparent',
              color: 'var(--ink-text)',
            },
            { transform: 'none' },
          ]
        : appear()
    },
  },
  {
    selector: `${timeline} :is(.thread-setup, .working-line)`,
    frames: () => [{ opacity: 0, transform: 'translateY(6px)' }, {}],
    timing: { delay: 160, duration: 320 },
  },
]

const fadeGreeting = (greeting: Element) => {
  const { left, top, width } = greeting.getBoundingClientRect()
  const ghost = document.createElement('div')

  ghost.className = greeting.className

  ghost.textContent = greeting.textContent

  ghost.ariaHidden = 'true'

  Object.assign(ghost.style, {
    position: 'fixed',
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    pointerEvents: 'none',
  })

  document.body.append(ghost)

  const fade = ghost.animate([{}, { opacity: 0, transform: 'translateY(-8px)' }], {
    duration: 100,
    easing: 'ease-out',
    fill: 'forwards',
  })

  const clear = () => {
    fade.cancel()

    ghost.remove()
  }

  fade.addEventListener('finish', clear)

  return clear
}

const startGlide = (from: Departure, input: InputId) => {
  const playing = new Map<Motion, { readonly element: Element; readonly animation: Animation }>()

  const clearGreeting = from.greeting === null ? undefined : fadeGreeting(from.greeting)
  let shown = false

  const play = (sheet: Element, motion: Motion) => {
    const element = sheet.querySelector(motion.selector)
    const current = playing.get(motion)

    if (element === null || element === current?.element) {
      return
    }

    const animation = element.animate(motion.frames(element, from), {
      duration: glideTime,
      easing: glideCurve,
      fill: 'backwards',
      ...motion.timing,
    })

    if (current !== undefined) {
      animation.currentTime = current.animation.currentTime

      current.animation.cancel()
    }

    playing.set(motion, { element, animation })
  }

  const swaps = new MutationObserver(() => {
    const sheet = document.querySelector(`.sheet[data-sent="${CSS.escape(input)}"]`)

    if (sheet !== null) {
      shown = true

      motions.forEach((motion) => play(sheet, motion))
    } else if (shown) {
      stop()
    }
  })

  const stop = () => {
    swaps.disconnect()

    clearGreeting?.()

    for (const { animation } of playing.values()) {
      animation.cancel()
    }
  }

  swaps.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-sent'],
  })

  return {
    stop,
    ended: () =>
      Promise.allSettled(Array.from(playing.values(), ({ animation }) => animation.finished)),
  }
}

export const GlideComposer = Command.make(
  'GlideComposer',
  { args: { input: InputId } },
  ({ input }) =>
    Effect.gen(function* () {
      const still = typeof document === 'undefined' || reducedMotion(document.documentElement)
      const from = still ? undefined : departure()

      if (from !== undefined) {
        const { ended } = yield* Effect.acquireRelease(
          Effect.sync(() => startGlide(from, input)),
          ({ stop }) => Effect.sync(stop),
        )

        yield* Effect.sleep(glideTime)

        yield* Effect.promise(ended)
      }

      return Component.noop
    }).pipe(Effect.scoped),
)

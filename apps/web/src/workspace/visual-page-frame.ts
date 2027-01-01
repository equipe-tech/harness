import { Effect, Latch, Option, Queue, Schema, Stream } from 'effect'

import { pageAnswerLength } from '../visual-page-messages.ts'
import type { PageInput, PageOutput, PageTheme } from '../visual-page-messages.ts'
import { boundedMemo } from './bounded-memo.ts'
import { nearViewport } from './near-viewport.ts'
import { EnvironmentProjection } from './services/EnvironmentProjection.ts'

const PageMessage = Schema.TaggedUnion({
  Opened: {},
  Resized: { height: Schema.Finite },
  Answered: { text: Schema.String.check(Schema.isMaxLength(pageAnswerLength)) },
  Failed: {},
}) satisfies Schema.Schema<PageOutput>

const decodeMessage = Schema.decodeUnknownOption(PageMessage)

const pageHeights = { min: 24, initial: 160, max: 1600 }

const openLimit = '10 seconds'

const themeTokens = [
  '--surface-frame',
  '--surface-sheet',
  '--surface-tray',
  '--surface-muted',
  '--surface-raised',
  '--surface-popover',
  '--ink-text',
  '--ink-text-muted',
  '--ink-text-faint',
  '--ink-primary',
  '--ink-on-primary',
  '--edge-default',
  '--edge-soft',
  '--state-hover',
  '--state-selected',
  '--state-press',
  '--control-primary',
  '--control-on-primary',
  '--control-secondary',
  '--control-field',
  '--control-badge',
  '--control-outline',
  '--control-focus-ring',
  '--type-sans',
  '--type-mono',
]

const lastHeights = boundedMemo(400_000, () => ({ height: pageHeights.initial }))

const themeOf = (frame: HTMLElement): PageTheme => {
  const style = getComputedStyle(frame)

  return {
    _tag: 'Theme',
    scheme: style.colorScheme,
    variables: Object.fromEntries(
      themeTokens.map((name) => [name, style.getPropertyValue(name).trim()]),
    ),
  }
}

type PageFrame = { readonly html: string; readonly width: number | null }

export type PageEvent = Extract<PageOutput, { _tag: 'Answered' | 'Failed' | 'Opened' }>

export const runVisualPage = (frame: HTMLIFrameElement, { html, width }: PageFrame) =>
  Stream.callback<PageEvent>((queue) =>
    Effect.gen(function* () {
      if ((yield* EnvironmentProjection)?.remote) {
        yield* Queue.offer(queue, { _tag: 'Failed' })

        return
      }

      const box = frame.parentElement
      const view = frame.ownerDocument.defaultView

      if (box === null || view === null) {
        return
      }

      const last = lastHeights(`${width}:${html}`)
      let { height } = last
      let fitting = 0

      const post = (input: PageInput) => frame.contentWindow?.postMessage(input, '*')

      const fit = () => {
        const scale = width === null ? 1 : Math.min(1, box.clientWidth / width)

        frame.style.setProperty('width', width === null ? '100%' : `${width}px`)

        frame.style.setProperty('height', `${height}px`)

        frame.style.setProperty('transform', scale === 1 ? 'none' : `scale(${scale})`)

        box.style.setProperty('height', `${Math.ceil(height * scale)}px`)
      }

      const opened = yield* Latch.make(false)

      const resize = (reported: number) => {
        const next = Math.min(pageHeights.max, Math.max(pageHeights.min, reported))

        if (next === height) {
          return
        }

        height = next

        last.height = next

        fitting ||= view.requestAnimationFrame(() => {
          fitting = 0

          fit()
        })
      }

      const receive = (event: MessageEvent<unknown>) => {
        if (event.source !== frame.contentWindow) {
          return
        }

        const message = Option.getOrUndefined(decodeMessage(event.data))

        switch (message?._tag) {
          case 'Opened':
            post(themeOf(frame))

            post({ _tag: 'Render', html })

            opened.openUnsafe()

            Queue.offerUnsafe(queue, message)

            break
          case 'Resized':
            resize(message.height)

            break
          case 'Answered':
            if (frame.ownerDocument.activeElement === frame) {
              Queue.offerUnsafe(queue, message)
            }

            break
          case 'Failed':
            Queue.offerUnsafe(queue, message)

            break
          case undefined:
            break
        }
      }

      const repaint = () => post(themeOf(frame))
      const listening = new AbortController()
      const { signal } = listening
      const resized = new ResizeObserver(fit)
      const themed = new MutationObserver(repaint)

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          listening.abort()

          view.cancelAnimationFrame(fitting)

          resized.disconnect()

          themed.disconnect()
        }),
      )

      view.addEventListener('message', receive, { signal })

      view.matchMedia('(prefers-color-scheme: light)').addEventListener('change', repaint, {
        signal,
      })

      resized.observe(box)

      themed.observe(frame.ownerDocument.documentElement, { attributes: true })

      fit()

      yield* nearViewport(box)

      frame.src = '/visual-page'

      yield* opened.await.pipe(
        Effect.timeoutOrElse({
          duration: openLimit,
          orElse: () => Queue.offer(queue, { _tag: 'Failed' }),
        }),
      )
    }),
  )

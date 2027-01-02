import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'
import { Command, Component, Renderer } from 'effect/ui'

export const ComposerField = Renderer.ref<HTMLElement>('ComposerField')

const composerFocusRequest = 'composer-focus'

export const listenForFocus = (node: HTMLElement, focus: () => void) => {
  node.addEventListener(composerFocusRequest, focus)

  return () => node.removeEventListener(composerFocusRequest, focus)
}

export const FocusComposer = Command.make('FocusComposer', {}, () =>
  Renderer.Refs.use((refs) => refs.lookup(ComposerField)).pipe(
    Effect.map((field) => {
      if (Option.isSome(field)) {
        field.value.dispatchEvent(new Event(composerFocusRequest))
      }

      return Component.noop
    }),
  ),
)

export const FocusThreadComposer = Command.make(
  'FocusThreadComposer',
  { args: { thread: ThreadId } },
  ({ thread }) =>
    Effect.sync(() => {
      const timeline = [...document.querySelectorAll<HTMLElement>('.timeline')].find(
        ({ dataset }) => dataset['thread'] === thread,
      )

      timeline?.parentElement
        ?.querySelector(':scope > .composer-area message-field')
        ?.dispatchEvent(new Event(composerFocusRequest))

      return Component.noop
    }),
)

import { Effect, Option } from 'effect'
import { Command, Component, Renderer } from 'effect/ui'

export const ComposerField = Renderer.ref<HTMLElement>('ComposerField')

const composerFocusRequest = 'composer-focus'

export const listenForFocus = (node: HTMLElement, focus: () => void) => {
  node.addEventListener(composerFocusRequest, focus)

  return () => node.removeEventListener(composerFocusRequest, focus)
}

export const requestFieldFocus = (field: HTMLElement) =>
  field.dispatchEvent(new Event(composerFocusRequest))

export const FocusComposer = Command.make('FocusComposer', {}, () =>
  Renderer.Refs.use((refs) => refs.lookup(ComposerField)).pipe(
    Effect.map((field) => {
      if (Option.isSome(field)) {
        requestFieldFocus(field.value)
      }

      return Component.noop
    }),
  ),
)

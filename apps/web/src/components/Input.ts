import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

type InputLook = { readonly size?: 'sm' | 'md' }

export const inputClass = ({ size = 'md' }: InputLook) =>
  size === 'md' ? 'input' : `input input-${size}`

type Press = { readonly key: string; readonly composing: boolean }

export const FocusField = Mount.make('FocusField', {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus()

    input.select()

    return Component.noop
  }),
)

export const fieldKeys =
  <Submitted, Cancelled>(submitted: Submitted, cancelled: Cancelled) =>
  ({ key, composing }: Press): Submitted | Cancelled | undefined => {
    if (composing) {
      return undefined
    }

    if (key === 'Enter') {
      return submitted
    }

    return key === 'Escape' ? cancelled : undefined
  }

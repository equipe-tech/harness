import type { AppEvents } from './app-definition.ts'
import type { AppMessage } from './app-state.ts'
import { windowActions } from './settings/window-settings.ts'

type Event = typeof AppEvents.Type

type WindowEvent = Extract<Event, { _tag: keyof typeof windowActions }>

type Editors = ReadonlyMap<
  string,
  { readonly root: { readonly send: (message: typeof AppMessage.Type) => void } }
>

export const windowEvent = (event: Event): event is WindowEvent => event._tag in windowActions

export const forwardSettings = (editors: Editors, owner: string, event: WindowEvent) => {
  if (event._tag !== 'ReceivedWindowSettings') {
    editors.get(owner)?.root.send(event)

    return
  }

  for (const [key, target] of editors) {
    if (key !== owner) {
      target.root.send(event)
    }
  }
}

import { Option } from 'effect'

import type { AppEvents } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { windowAlert } from './settings/window-toasts.ts'
import { attentionEvents } from './workspace/environment-directory.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'

type Event = typeof AppEvents.Type

type Choice = Extract<Event, { _tag: 'ChoseEnvironment' }>

export type AttentionEvent = Extract<Event, { _tag: keyof typeof attentionEvents }>

type Relayed = Extract<Event, { _tag: 'RelayedAlert' }>

type Entry = EnvironmentDirectory['entries'][number]

type Root = { readonly send: (message: typeof AppMessage.Type) => void }

const actions = { Open: AppMessage.OpenedAlert, Dismiss: AppMessage.DismissedAlert }

const relayAlert = (
  { key, action }: Relayed,
  rootOf: (environment: string) => Root | undefined,
) => {
  const alert = Option.getOrUndefined(windowAlert(key))

  if (alert) {
    rootOf(alert.environment)?.send(actions[action]({ key: alert.key }))
  }
}

export const arrive = (root: Root, { thread, sideChat, newChat, project, group }: Choice) => {
  if (thread) {
    root.send(AppMessage.PickedThread({ id: thread }))

    if (sideChat) {
      root.send(AppMessage.OpenedSideChat({ id: sideChat }))
    }
  } else if (newChat) {
    root.send(AppMessage.StartedChat({ ...(project && { project }), ...(group && { group }) }))
  }
}

type Window = {
  readonly entries: Map<string, Entry>
  readonly rootOf: (environment: string) => Root | undefined
  readonly changed: (environment: string) => void
}

export const attentionEvent = (event: Event): event is AttentionEvent =>
  event._tag in attentionEvents

export const receiveAttention = (window: Window, id: string, event: AttentionEvent) => {
  if (event._tag === 'RelayedAlert') {
    relayAlert(event, window.rootOf)

    return
  }

  const { sends } = event
  const entry = window.entries.get(id)

  if (entry && (entry.sends ?? []).length + sends.length > 0) {
    window.entries.set(id, { ...entry, sends })

    window.changed(id)
  }
}

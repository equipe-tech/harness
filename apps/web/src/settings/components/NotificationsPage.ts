import { Effect, Layer, Schedule, Schema, Stream } from 'effect'
import { Command, Component, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect, Switch } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { playCompletionSound } from '../completion-sound.ts'
import { CompletionSound, Preferences } from '../preferences.ts'
import { settingsSelect } from './SettingsSelect.ts'

export const NotificationAccess = Schema.Literals(['Granted', 'Default', 'Denied', 'Unsupported'])

export type NotificationAccess = typeof NotificationAccess.Type

const accessOf: Record<NotificationPermission, NotificationAccess> = {
  granted: 'Granted',
  default: 'Default',
  denied: 'Denied',
}

const currentAccess = () =>
  typeof Notification === 'undefined' ? 'Unsupported' : accessOf[Notification.permission]

const accessChanges = Stream.fromEffect(Effect.sync(currentAccess)).pipe(
  Stream.repeat(Schedule.spaced('2 seconds')),
  Stream.changes,
)

export class RequestNotificationAccess extends Command.Service<RequestNotificationAccess>()(
  'settings/RequestNotificationAccess',
  { success: NotificationAccess },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      typeof Notification === 'undefined'
        ? Effect.succeed<NotificationAccess>('Unsupported')
        : Effect.promise(() => Notification.requestPermission()).pipe(
            Effect.map((permission) => accessOf[permission]),
            Effect.orElseSucceed(currentAccess),
          ),
    ),
  )
}

export class PlayCompletionSound extends Command.Service<PlayCompletionSound>()(
  'settings/PlayCompletionSound',
  { args: { sound: CompletionSound } },
) {
  static readonly layer = this.toLayer(Effect.succeed(({ sound }) => playCompletionSound(sound)))
}

export const NotificationsPageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
})

export const NotificationsPageMessage = UiSchema.TaggedEnum({
  ChangedAccess: { access: NotificationAccess },
  ToggledSystemNotifications: { checked: Schema.Boolean },
  ReceivedAccess: { access: NotificationAccess },
  ChangedSoundMenu: { open: Schema.Boolean },
  PickedSound: { sound: CompletionSound },
  ClickedPlaySound: {},
})

export const NotificationsPageModel = Schema.Struct({
  access: Schema.NullOr(NotificationAccess),
  soundMenu: Schema.Boolean,
})

const SoundSelect = makeSelect({ value: CompletionSound })

const sounds = CompletionSound.literals.map((value) => ({ value, label: value }))

const blockedCopy: Partial<Record<NotificationAccess, readonly [string, string]>> = {
  Denied: [
    'This browser is blocking notifications',
    'Allow notifications for this site in the browser settings.',
  ],
  Unsupported: [
    'This browser cannot show notifications',
    'Open Harness in a browser that supports notifications.',
  ],
}

const blockedNotice = <M>(h: Html.H<M>, access: NotificationAccess | null) => {
  const copy = access === null ? undefined : blockedCopy[access]

  return (
    copy !== undefined &&
    h.div
      .class('settings-notice')
      .attr('role', 'status')
      .children(
        icon(h, 'bellOff'),
        h.div
          .class('settings-row-text')
          .children(
            h.span.class('settings-row-title settings-strong').children(copy[0]),
            h.span.class('settings-row-detail').children(copy[1]),
          ),
      )
  )
}

const blocked = (access: NotificationAccess | null) =>
  access === 'Denied' || access === 'Unsupported'

export const NotificationsPageNoDeps = Html.component({
  name: 'NotificationsPage',
  props: Schema.Struct({ preferences: Preferences }),
  model: NotificationsPageModel,
  message: NotificationsPageMessage,
  events: NotificationsPageEvents,
}).make({
  init: () => ({ access: null, soundMenu: false }),
  update: {
    ChangedAccess: ($, { access }) => $.evolve({ access }),
    ToggledSystemNotifications: ($, { checked }) => {
      const change = (systemNotifications: boolean) =>
        NotificationsPageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, systemNotifications },
        })

      if (!checked) {
        return $.emit(change(false))
      }

      if ($.model.access === 'Granted') {
        return $.emit(change(true))
      }

      return blocked($.model.access)
        ? $.model
        : $.run(
            RequestNotificationAccess.make().pipe(
              Command.map((access) => NotificationsPageMessage.ReceivedAccess({ access })),
            ),
          )
    },
    ReceivedAccess: ($, { access }) =>
      access === 'Granted'
        ? $.evolve({ access }).emit(
            NotificationsPageEvents.RequestedPreferences({
              preferences: { ...$.props.preferences, systemNotifications: true },
            }),
          )
        : $.evolve({ access }),
    ChangedSoundMenu: ($, { open }) => $.evolve({ soundMenu: open }),
    PickedSound: ($, { sound }) =>
      $.evolve({ soundMenu: false })
        .emit(
          NotificationsPageEvents.RequestedPreferences({
            preferences: { ...$.props.preferences, completionSound: sound },
          }),
        )
        .run(PlayCompletionSound.make({ sound }).pipe(Command.asNoop)),
    ClickedPlaySound: ($) =>
      $.run(
        PlayCompletionSound.make({ sound: $.props.preferences.completionSound }).pipe(
          Command.asNoop,
        ),
      ),
  },
  subscriptions: () => [
    Subscription.make(
      'notification-access',
      Stream.map(accessChanges, (access) => NotificationsPageMessage.ChangedAccess({ access })),
    ),
  ],
  view: (h, model) => {
    const { preferences } = h.props
    const off = blocked(model.access)

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Notifications'),
      blockedNotice(h, model.access),
      h.div.class('settings-rows').children(
        h.div
          .class('settings-row')
          .attr('data-disabled', off ? '' : undefined)
          .children(
            h.span
              .class('settings-row-title')
              .attr('id', 'system-notifications')
              .children('System notifications'),
            Switch(h, {
              props: {
                checked: preferences.systemNotifications && model.access === 'Granted',
                disabled: off || model.access === null,
              },
              onToggle: ({ checked }) =>
                NotificationsPageMessage.ToggledSystemNotifications({ checked }),
              view: (parts) =>
                parts
                  .root(
                    h.button
                      .class('switch')
                      .attrs({ type: 'button', 'aria-labelledby': 'system-notifications' }),
                  )
                  .children(parts.thumb(h.span.class('switch-thumb'))),
            }),
          ),
        h.div.class('settings-row').children(
          h.span
            .class('settings-row-title')
            .attr('id', 'completion-sound')
            .children('Completion sound'),
          h.div.class('settings-row-control').children(
            h.button
              .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
              .attrs({
                type: 'button',
                'aria-label': 'Play completion sound',
                title: 'Play completion sound',
              })
              .disabled(preferences.completionSound === 'None')
              .on('click', NotificationsPageMessage.ClickedPlaySound())
              .children(icon(h, 'play')),
            settingsSelect(h, SoundSelect, {
              key: 'completion-sound',
              labelledBy: 'completion-sound',
              open: model.soundMenu,
              value: preferences.completionSound,
              items: sounds,
              picked: (sound) => NotificationsPageMessage.PickedSound({ sound }),
              changedOpen: (open) => NotificationsPageMessage.ChangedSoundMenu({ open }),
            }),
          ),
        ),
      ),
    )
  },
})

export const NotificationsPage = NotificationsPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(RequestNotificationAccess.layer, PlayCompletionSound.layer)),
)

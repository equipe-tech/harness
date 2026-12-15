import { Effect, Layer, Schema, Stream } from 'effect'
import { Command, Component, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect, Switch } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { playCompletionSound } from '../completion-sound.ts'
import { CompletionSound, NotificationContent, Preferences } from '../preferences.ts'
import { accessChanges, currentAccess, NotificationAccess } from '../system-notifications.ts'
import { settingsSelect } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'

class RequestNotificationAccess extends Command.Service<RequestNotificationAccess>()(
  'settings/RequestNotificationAccess',
  { success: NotificationAccess },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      typeof Notification === 'undefined'
        ? Effect.succeed<NotificationAccess>('Unsupported')
        : Effect.promise(() => Notification.requestPermission()).pipe(
            Effect.map(currentAccess),
            Effect.orElseSucceed(currentAccess),
          ),
    ),
  )
}

class PlayCompletionSound extends Command.Service<PlayCompletionSound>()(
  'settings/PlayCompletionSound',
  { args: { sound: CompletionSound } },
) {
  static readonly layer = this.toLayer(Effect.succeed(({ sound }) => playCompletionSound(sound)))
}

const NotificationsPageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
})

const NotificationsPageMessage = UiSchema.TaggedEnum({
  ChangedAccess: { access: NotificationAccess },
  ToggledInAppNotifications: { checked: Schema.Boolean },
  ToggledSystemNotifications: { checked: Schema.Boolean },
  ReceivedAccess: { access: NotificationAccess },
  ChangedContentMenu: { open: Schema.Boolean },
  PickedContent: { notificationContent: NotificationContent },
  ChangedSoundMenu: { open: Schema.Boolean },
  PickedSound: { sound: CompletionSound },
  ClickedPlaySound: {},
})

const NotificationsPageModel = Schema.Struct({
  access: Schema.NullOr(NotificationAccess),
  contentMenu: Schema.Boolean,
  soundMenu: Schema.Boolean,
})

const ContentSelect = makeSelect({ value: NotificationContent })

const contentLevels = NotificationContent.literals.map((value) => ({ value, label: value }))

const examples: Record<NotificationContent, readonly [string, string]> = {
  Private: ['Harness', 'Answer needed'],
  Names: ['Answer needed: Import customers', 'Billing'],
  Preview: ['Answer needed: Import customers', 'Billing · Which column contains the customer ID?'],
}

const SoundSelect = makeSelect({ value: CompletionSound })

const sounds = CompletionSound.literals.map((value) => ({ value, label: value }))

const blockedCopy: Partial<Record<NotificationAccess, readonly [string, string]>> = {
  Denied: [
    'This browser is blocking system notifications',
    'Allow notifications for this site in the browser settings.',
  ],
  Unsupported: [
    'This browser cannot show system notifications',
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

const NotificationsPageNoDeps = Html.component({
  name: 'NotificationsPage',
  props: Schema.Struct({ preferences: Preferences }),
  model: NotificationsPageModel,
  message: NotificationsPageMessage,
  events: NotificationsPageEvents,
}).make({
  init: () => ({ access: null, contentMenu: false, soundMenu: false }),
  update: {
    ChangedAccess: ($, { access }) => $.evolve({ access }),
    ToggledInAppNotifications: ($, { checked }) =>
      $.emit(
        NotificationsPageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, inAppNotifications: checked },
        }),
      ),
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
    ChangedContentMenu: ($, { open }) => $.evolve({ contentMenu: open }),
    PickedContent: ($, { notificationContent }) =>
      $.evolve({ contentMenu: false }).emit(
        NotificationsPageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, notificationContent },
        }),
      ),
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
    const [title, body] = examples[preferences.notificationContent]

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Notifications'),
      blockedNotice(h, model.access),
      h.div.class('settings-rows').children(
        switchRow(h, {
          id: 'in-app-notifications',
          title: 'In-app notifications',
          detail: 'Show thread and quota alerts while you’re working elsewhere in Harness.',
          checked: preferences.inAppNotifications,
          toggled: (checked) => NotificationsPageMessage.ToggledInAppNotifications({ checked }),
        }),
        h.div
          .class('settings-row')
          .attr('data-disabled', off ? '' : undefined)
          .children(
            h.div
              .class('settings-row-text')
              .children(
                h.span
                  .class('settings-row-title')
                  .attr('id', 'system-notifications')
                  .children('System notifications'),
                h.span
                  .class('settings-row-detail')
                  .attr('id', 'system-notifications-detail')
                  .children(
                    'Show thread alerts when Harness is in the background. Also get quota notices at 90% usage and after confirmed resets.',
                  ),
              ),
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
                    h.button.class('switch').attrs({
                      type: 'button',
                      'aria-labelledby': 'system-notifications',
                      'aria-describedby': 'system-notifications-detail',
                    }),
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
      h.div.class('settings-rows').children(
        h.div.class('settings-row').children(
          h.div
            .class('settings-row-text')
            .children(
              h.span
                .class('settings-row-title')
                .attr('id', 'notification-content')
                .children('System notification content'),
              h.span
                .class('settings-row-detail')
                .attr('id', 'notification-content-detail')
                .children(
                  'Applies only to thread alerts. Names and excerpts may appear on your lock screen.',
                ),
            ),
          settingsSelect(h, ContentSelect, {
            key: 'notification-content',
            labelledBy: 'notification-content',
            describedBy: 'notification-content-detail',
            open: model.contentMenu,
            value: preferences.notificationContent,
            items: contentLevels,
            picked: (notificationContent) =>
              NotificationsPageMessage.PickedContent({ notificationContent }),
            changedOpen: (open) => NotificationsPageMessage.ChangedContentMenu({ open }),
          }),
        ),
        h.div
          .class('settings-row')
          .children(
            h.div
              .class('settings-row-text')
              .attrs({ role: 'status', 'aria-label': 'Example notification' })
              .children(
                h.span.class('settings-row-title settings-strong').children(title),
                h.span.class('settings-row-detail').children(body),
              ),
            h.span.class('settings-row-detail').children('Example'),
          ),
      ),
    )
  },
})

export const NotificationsPage = NotificationsPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(RequestNotificationAccess.layer, PlayCompletionSound.layer)),
)

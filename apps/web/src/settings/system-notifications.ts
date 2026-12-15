import { Effect, Schedule, Schema, Stream } from 'effect'

export const NotificationAccess = Schema.Literals(['Granted', 'Default', 'Denied', 'Unsupported'])

export type NotificationAccess = typeof NotificationAccess.Type

const accessOf: Record<NotificationPermission, NotificationAccess> = {
  granted: 'Granted',
  default: 'Default',
  denied: 'Denied',
}

export const currentAccess = () =>
  typeof Notification === 'undefined' ? 'Unsupported' : accessOf[Notification.permission]

export const accessChanges = Stream.fromEffect(Effect.sync(currentAccess)).pipe(
  Stream.repeat(Schedule.spaced('2 seconds')),
  Stream.changes,
)

export const pageInView = () => document.visibilityState === 'visible' && document.hasFocus()

type Notice = { readonly title?: string; readonly body: string; readonly tag: string }

const openNotification = ({ title = 'Harness', ...notice }: Notice) =>
  Effect.try(() =>
    currentAccess() !== 'Granted' || pageInView()
      ? null
      : new Notification(title, { ...notice, silent: true }),
  )

const clickOf = (notification: Notification) =>
  Effect.callback<boolean>((resume) => {
    notification.onclick = () => {
      resume(Effect.succeed(true))

      window.focus()

      notification.close()
    }

    notification.onclose = () => resume(Effect.succeed(false))

    notification.onerror = () => resume(Effect.succeed(false))

    return Effect.sync(() => notification.close())
  })

export const showNotification = (notice: Notice) =>
  openNotification(notice).pipe(
    Effect.flatMap((notification) =>
      notification === null ? Effect.succeed(false) : clickOf(notification),
    ),
    Effect.orElseSucceed(() => false),
  )

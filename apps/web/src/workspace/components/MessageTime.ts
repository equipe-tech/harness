import type { Html } from 'effect/ui/html'

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

export const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export const clockTime = (at: number) => clock.format(at)

export const messageTime = <M>(h: Html.H<M>, sentAt: number) =>
  h.time
    .attrs({ datetime: new Date(sentAt).toISOString(), title: dateTime.format(sentAt) })
    .children(clockTime(sentAt))

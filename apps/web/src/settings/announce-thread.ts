import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema, Struct } from 'effect'
import { Command } from 'effect/ui'

import { AlertContent, alertText } from './alert-content.ts'
import { previewReader } from './alert-previews.ts'
import { playCompletionSound } from './completion-sound.ts'
import { CompletionSound } from './preferences.ts'
import { systemNotifier } from './system-notifications.ts'
import { alertToaster } from './window-toasts.ts'

export const OpenAlert = Schema.Struct({
  id: ThreadId,
  key: Schema.String,
  level: AlertContent.fields.level,
  status: AlertContent.fields.status,
  channel: Schema.Literals(['Toast', 'System', 'Sound']),
})

const Delivery = Schema.Struct({
  environment: Schema.optionalKey(Schema.String),
  id: ThreadId,
  key: Schema.String,
  channel: OpenAlert.fields.channel,
  content: AlertContent,
  sound: CompletionSound,
})

type Delivery = typeof Delivery.Type

const readDetail = (
  { id, content: { alert, level } }: Delivery,
  read: Effect.Success<typeof previewReader>,
) =>
  level === 'Preview' && alert && alert.kind !== 'Failed'
    ? read({ id, kind: alert.kind, sequence: alert.sequence })
    : Effect.succeed(null)

const announce = Effect.gen(function* () {
  const toaster = yield* alertToaster
  const system = yield* systemNotifier
  const read = yield* previewReader

  const toast = Effect.fnUntraced(function* (notice: Delivery) {
    const { key: id, content } = notice

    yield* toaster.add({ id, ...alertText(content, null) })

    const excerpt = yield* readDetail(notice, read)

    if (excerpt === undefined) {
      return null
    }

    if (excerpt !== null) {
      yield* toaster.update({ id, ...alertText(content, excerpt) })
    }

    return yield* Effect.never
  })

  return Effect.fnUntraced(function* (notice: Delivery) {
    const { key } = notice

    yield* playCompletionSound(notice.sound)

    if (notice.channel === 'Toast') {
      return yield* toast(notice).pipe(Effect.ensuring(toaster.close(key)))
    }

    if (notice.channel === 'Sound' || system.currentAccess() !== 'Granted') {
      return null
    }

    const excerpt = yield* readDetail(notice, read)

    if (excerpt === undefined) {
      return null
    }

    const { title, description } = alertText(notice.content, excerpt)

    const clicked = yield* system.show(
      {
        title,
        body: description,
        tag: notice.environment ? JSON.stringify([notice.environment, notice.id]) : notice.id,
      },
      Struct.pick(notice.content, ['level', 'status']),
    )

    return clicked ? notice.id : null
  })
})

export class AnnounceThread extends Command.Service<AnnounceThread>()('settings/AnnounceThread', {
  args: Delivery.fields,
  success: Schema.NullOr(ThreadId),
  mode: 'switch',
  group: ['key'],
}) {
  static readonly layer = this.toLayer(announce)
}

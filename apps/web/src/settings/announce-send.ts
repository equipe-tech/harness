import { InputId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { SendIssue, sendIssueLabel } from '../workspace/send-issue.ts'
import { labelText } from './alert-content.ts'
import { OpenAlert } from './announce-thread.ts'
import { playCompletionSound } from './completion-sound.ts'
import { CompletionSound } from './preferences.ts'
import { systemNotifier } from './system-notifications.ts'
import { alertToaster } from './window-toasts.ts'

const { key, channel, level } = OpenAlert.fields

export const sendFields = {
  sends: Schema.NullOr(Schema.Array(SendIssue)),
  sendAlerts: Schema.Array(Schema.Struct({ key, channel, level })),
  newChatFailure: Schema.NullOr(
    Schema.Struct({ inputId: InputId, reason: WorkspaceError.fields.reason }),
  ),
}

export const initialSends = { sends: null, sendAlerts: [], newChatFailure: null }

const Delivery = Schema.Struct({
  key,
  tag: Schema.String,
  channel,
  level,
  environment: Schema.String,
  issue: SendIssue,
  sound: CompletionSound,
})

type Delivery = typeof Delivery.Type

const sendText = ({ level, environment, issue }: Delivery) => {
  const label = sendIssueLabel(issue)

  if (level === 'Private') {
    return { title: 'Harness', description: label }
  }

  const title = issue.title === null ? '' : labelText(issue.title)

  return { title: title === '' ? label : `${label}: ${title}`, description: labelText(environment) }
}

const announce = Effect.gen(function* () {
  const toaster = yield* alertToaster
  const system = yield* systemNotifier

  return Effect.fnUntraced(function* (notice: Delivery) {
    const { key, tag, channel, level, sound } = notice
    const { title, description } = sendText(notice)

    yield* playCompletionSound(sound)

    if (channel === 'Toast') {
      return yield* toaster
        .add({ id: key, type: 'send', title, description })
        .pipe(Effect.andThen(Effect.never), Effect.ensuring(toaster.close(key)))
    }

    return channel === 'System'
      ? yield* system.show({ title, body: description, tag }, { level, status: 'Failed' })
      : false
  })
})

export class AnnounceSend extends Command.Service<AnnounceSend>()('settings/AnnounceSend', {
  args: Delivery.fields,
  success: Schema.Boolean,
  mode: 'switch',
  group: ['key'],
}) {
  static readonly layer = this.toLayer(announce)
}

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command, UiSchema } from 'effect/ui'
import { Html, HtmlFiles } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { CopyText } from '../thread-organization.ts'

export class RevealMessageFile extends Command.Service<RevealMessageFile>()(
  'workspace/RevealMessageFile',
  { args: { id: ThreadId, path: Schema.String }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.RevealMessageFile(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const Action = Schema.Literals(['Copy', 'Reveal', 'Download'])

type Action = typeof Action.Type

const Status = Schema.Literals(['Idle', 'Pending', 'Succeeded', 'Failed'])

const MessageFileActionsMessage = UiSchema.TaggedEnum({
  ClickedAction: { action: Action },
  SettledAction: { action: Action, succeeded: Schema.Boolean },
})

const settled = (action: Action, succeeded: boolean) =>
  MessageFileActionsMessage.SettledAction({ action, succeeded })

const report = (action: Action) => ({
  onSuccess: () => settled(action, true),
  onFailure: () => settled(action, false),
})

const DownloadMessageFile = Command.make(
  'workspace/DownloadMessageFile',
  { args: { file: Schema.instanceOf(File) } },
  ({ file }) =>
    typeof URL.createObjectURL === 'function'
      ? HtmlFiles.download(file).pipe(Effect.as(settled('Download', true)))
      : Effect.succeed(settled('Download', false)),
)

const labels = {
  Copy: { Idle: 'Copy path', Pending: 'Copying…', Succeeded: 'Copied', Failed: 'Copy failed' },
  Reveal: { Idle: 'Reveal', Pending: 'Revealing…', Succeeded: 'Revealed', Failed: 'Reveal failed' },
  Download: {
    Idle: 'Download',
    Pending: 'Starting…',
    Succeeded: 'Download',
    Failed: 'Download unavailable',
  },
}

const icons = { Copy: 'copy', Reveal: 'folder', Download: 'importFile' } as const

export const MessageFileActions = Html.component({
  name: 'MessageFileActions',
  props: Schema.Struct({
    thread: ThreadId,
    path: Schema.String,
    file: Schema.NullOr(Schema.instanceOf(File)),
    canReveal: Schema.Boolean,
  }),
  model: Schema.Struct({ Copy: Status, Reveal: Status, Download: Status }),
  message: MessageFileActionsMessage,
}).make({
  init: () => ({ Copy: 'Idle', Reveal: 'Idle', Download: 'Idle' }),
  update: {
    ClickedAction: ($, { action }) => {
      if (
        $.model[action] === 'Pending' ||
        (action !== 'Copy' && $.props.file === null) ||
        (action === 'Reveal' && !$.props.canReveal)
      ) {
        return $.model
      }

      const { thread: id, path, file } = $.props
      const pending = $.evolve({ [action]: 'Pending' })

      switch (action) {
        case 'Copy':
          return pending.run(CopyText.make({ text: path }).pipe(Command.match(report(action))))
        case 'Reveal':
          return pending.run(
            RevealMessageFile.make({ id, path }).pipe(Command.match(report(action))),
          )
        case 'Download':
          return file === null ? $.model : pending.run(DownloadMessageFile.make({ file }))
      }
    },
    SettledAction: ($, { action, succeeded }) =>
      $.evolve({ [action]: succeeded ? 'Succeeded' : 'Failed' }),
  },
  view: (h, model) =>
    h.div.class('message-file-actions').children(
      Action.literals.map((action) => {
        if (action === 'Reveal' && !h.props.canReveal) {
          return undefined
        }

        const status = model[action]
        const pending = status === 'Pending'
        const done = status === 'Succeeded' && action !== 'Download'

        return h.button
          .key(action)
          .class(buttonClass({ variant: 'ghost' }))
          .attrs({
            type: 'button',
            'aria-busy': `${pending}`,
            'aria-live': 'polite',
            title: status === 'Failed' ? `Retry: ${labels[action].Idle}` : labels[action].Idle,
          })
          .disabled(pending || (action !== 'Copy' && h.props.file === null))
          .on('click', MessageFileActionsMessage.ClickedAction({ action }))
          .children(icon(h, done ? 'check' : icons[action]), labels[action][status])
      }),
    ),
})

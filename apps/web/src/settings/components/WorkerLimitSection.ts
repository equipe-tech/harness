import { maxWorkerLimit, WorkerLimit } from '@harness/contracts/worker-limit'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { fieldKeys, inputClass } from '#components/Input'

import { GetWorkerLimit } from '../../queries/GetWorkerLimit.ts'
import { requireServerSupport, WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { canEditSetting, savedSettingHeader, SettingSave, unloadedSettings } from './SettingSave.ts'

export class SetWorkerLimit extends Command.Service<SetWorkerLimit>()('settings/SetWorkerLimit', {
  args: { limit: WorkerLimit },
  success: WorkerLimit,
  error: WorkspaceError,
  invalidates: () => [GetWorkerLimit.entry({})],
  writes: (limit) => [GetWorkerLimit.set({}, limit)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.SetWorkerLimit(request)),
    ),
  )
}

const WorkerLimitSectionMessage = UiSchema.TaggedEnum({
  EditedLimit: { text: Schema.String },
  ResetLimit: {},
  RequestedSave: {},
  SavedLimit: { limit: WorkerLimit },
  FailedSave: { reason: WorkspaceError.fields.reason },
})

const validLimit = Schema.is(WorkerLimit)

const parsedLimit = (text: string) => {
  const limit = /^\d+$/u.test(text.trim()) ? Number(text) : undefined

  return validLimit(limit) ? limit : undefined
}

type H = Html.H<typeof WorkerLimitSectionMessage.Type>

const subject = 'worker limit'

const unloaded = (h: H, limit: AsyncResult.AsyncResult<number, WorkspaceError>) =>
  Option.getOrUndefined(AsyncResult.error(limit))?.reason === 'ServerOutdated'
    ? h.p
        .class('settings-row-error')
        .attr('role', 'alert')
        .children('The Harness server is older than this page. Update it, then try again.')
    : unloadedSettings(h, subject, AsyncResult.isFailure(limit))

type LimitRow = {
  readonly draft: string | null
  readonly current: number
  readonly live: boolean
  readonly saving: boolean
}

const limitRow = (h: H, { draft, current, live, saving }: LimitRow) => {
  const invalid = draft !== null && parsedLimit(draft) === undefined

  return h.div.class('settings-row').children(
    h.div.class('settings-row-text').children(
      h.label.class('settings-row-title').attr('for', 'worker-limit').children('Parallel workers'),
      h.span
        .class(invalid ? 'settings-row-error' : 'settings-row-detail')
        .attr('id', 'worker-limit-detail')
        .children(
          invalid
            ? `Enter a whole number from 1 to ${maxWorkerLimit}.`
            : `The most workers one thread can wait for at once, from 1 to ${maxWorkerLimit}. Lowering it stops no running worker.`,
        ),
    ),
    h.div.class('settings-row-control').children(
      h.input
        .class(`worker-limit ${inputClass({ size: 'sm' })}`)
        .attrs({
          id: 'worker-limit',
          inputmode: 'numeric',
          autocomplete: 'off',
          'aria-describedby': 'worker-limit-detail',
          'aria-invalid': invalid ? 'true' : 'false',
        })
        .value(draft ?? String(current))
        .disabled(!live)
        .on('input', ({ value }) => WorkerLimitSectionMessage.EditedLimit({ text: value }))
        .on(
          'keydown',
          fieldKeys(
            WorkerLimitSectionMessage.RequestedSave(),
            draft === null ? undefined : WorkerLimitSectionMessage.ResetLimit(),
          ),
          { preventDefault: true },
        ),
      draft !== null &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attrs({ type: 'button', 'aria-label': 'Save parallel workers' })
          .disabled(!live || invalid || saving)
          .on('click', WorkerLimitSectionMessage.RequestedSave())
          .children('Save'),
    ),
  )
}

export const WorkerLimitSectionNoDeps = Html.component({
  name: 'WorkerLimitSection',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: Schema.Struct({ draft: Schema.NullOr(Schema.String), save: SettingSave }),
  message: WorkerLimitSectionMessage,
  queries: { limit: { query: GetWorkerLimit, args: () => ({}) } },
}).make({
  init: () => ({ draft: null, save: SettingSave.Idle() }),
  update: {
    EditedLimit: ($, { text }) =>
      $.evolve({
        draft: text,
        save: $.model.save._tag === 'Saving' ? $.model.save : SettingSave.Idle(),
      }),
    ResetLimit: ($) =>
      $.evolve({
        draft: null,
        save: $.model.save._tag === 'Failed' ? SettingSave.Idle() : $.model.save,
      }),
    RequestedSave: ($) => {
      const { draft, save } = $.model
      const limit = draft === null ? undefined : parsedLimit(draft)

      if (!canEditSetting($.props.live, save, false) || limit === undefined) {
        return $.model
      }

      return $.evolve({ save: SettingSave.Saving() }).run(
        SetWorkerLimit.make({ limit }).pipe(
          Command.match({
            onSuccess: (saved) => WorkerLimitSectionMessage.SavedLimit({ limit: saved }),
            onFailure: ({ reason }) => WorkerLimitSectionMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedLimit: ($, { limit }) => {
      const { draft } = $.model
      const settled = draft === null || parsedLimit(draft) === limit

      return $.evolve({
        draft: settled ? null : draft,
        save: settled ? SettingSave.Saved() : SettingSave.Idle(),
      })
    },
    FailedSave: ($, { reason }) => $.evolve({ save: SettingSave.Failed({ reason }) }),
  },
  view: (h, { draft, save }) => {
    const { limit } = h.queries
    const { live } = h.props
    const current = Option.getOrUndefined(AsyncResult.value(limit))

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'settings-workers')
      .children(
        savedSettingHeader(h, {
          id: 'settings-workers',
          title: 'Workers',
          subject,
          save,
          live,
          refreshing: false,
        }),
        current === undefined
          ? unloaded(h, limit)
          : h.div
              .class('settings-rows')
              .children(limitRow(h, { draft, current, live, saving: save._tag === 'Saving' })),
      )
  },
})

export const WorkerLimitSection = WorkerLimitSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetWorkerLimit.layer, SetWorkerLimit.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)

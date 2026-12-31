import { DecisionObserver, ObserverSettings } from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ModelChoice } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetObserverReport } from '../../queries/GetObserverReport.ts'
import { GetObserverModels, GetObserverSettings } from '../../queries/GetObserverSettings.ts'
import { DecisionUsageSummary } from '../../workspace/components/DecisionUsage.ts'
import { modelMenu } from '../../workspace/model-menu.ts'
import { chosenModel, modelSummary } from '../../workspace/model-settings.ts'
import { requireServerSupport, WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { ModelPreferences, pickerModels } from '../model-preferences.ts'
import { BoardSection } from './BoardSection.ts'
import { canEditSetting, savedSettingHeader, SettingSave, unloadedSettings } from './SettingSave.ts'
import { switchRow } from './SwitchRow.ts'

const sameObserver = Schema.toEquivalence(DecisionObserver)

class ConfigureObserver extends Command.Service<ConfigureObserver>()('settings/ConfigureObserver', {
  args: ObserverSettings.fields,
  success: ObserverSettings,
  error: WorkspaceError,
  invalidates: () => [GetObserverSettings.entry({})],
  writes: (settings) => [GetObserverSettings.set({}, settings)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (draft) =>
        requireServerSupport(client.UpdateObserverSettings(draft)).pipe(
          Effect.filterOrFail(
            (saved) => sameObserver(saved.observer, draft.observer),
            () => new WorkspaceError({ reason: 'InvalidSettings' }),
          ),
        ),
    ),
  )
}

const ExperimentalPageModel = Schema.Struct({
  open: Schema.Boolean,
  search: Schema.String,
  draft: Schema.NullOr(ObserverSettings),
  save: SettingSave,
})

type Model = typeof ExperimentalPageModel.Type

const Message = UiSchema.TaggedEnum({
  OpenedMenu: {},
  ClosedMenu: {},
  EditedSearch: { text: Schema.String },
  PickedModel: { model: Schema.String, thinking: Schema.String },
  ToggledObserver: { enabled: Schema.Boolean },
  SavedSettings: {},
  FailedSave: { reason: WorkspaceError.fields.reason },
})

type H = Html.H<typeof Message.Type>

type Queries = {
  readonly choices: AsyncResult.AsyncResult<ReadonlyArray<ModelChoice>, WorkspaceError>
  readonly settings: AsyncResult.AsyncResult<ObserverSettings, WorkspaceError>
}

const subject = 'observer settings'

const observerModels = (
  catalog: ReadonlyArray<ModelChoice>,
  picker: ModelPreferences['picker'],
  current: string,
) => {
  const listed = pickerModels(catalog, picker)

  const shown = listed.some(({ id }) => id === current)
    ? listed
    : [...catalog.filter(({ id }) => id === current), ...listed]

  return shown.flatMap((model) =>
    model.thinkingLevels.length > 0 ? [{ ...model, speeds: [] }] : [],
  )
}

const observerView = (
  { draft, save }: Model,
  { choices, settings }: Queries,
  { live, picker }: { readonly live: boolean; readonly picker: ModelPreferences['picker'] },
) => {
  if (!AsyncResult.isSuccess(choices) || !AsyncResult.isSuccess(settings)) {
    return undefined
  }

  const saved = settings.value
  const observer = draft?.observer ?? saved.observer
  const models = observerModels(choices.value, picker, observer.model)
  const choice = models.find(({ id }) => id === observer.model)

  return {
    saved,
    observer,
    models,
    choice,
    supported: choice?.thinkingLevels.includes(observer.thinking) === true,
    editable: canEditSetting(live, save, choices.waiting || settings.waiting),
  }
}

type View = NonNullable<ReturnType<typeof observerView>>

const observerChoice = ({ models, observer }: View) => {
  const saved = { model: observer.model, thinking: observer.thinking, speed: 'standard' }

  return chosenModel(
    models.filter(({ id }) => id === observer.model),
    saved,
    null,
  )
}

const observerRow = (h: H, model: Model, view: View) => {
  const { models, choice, observer, supported, editable } = view
  const chosen = observerChoice(view)

  return h.div.class('settings-row default-model-row').children(
    h.div.class('settings-row-text').children(
      h.span.class('settings-row-title').attr('id', 'observer-model').children('Observer model'),
      supported
        ? h.span
            .class('settings-row-detail')
            .attr('id', 'observer-model-detail')
            .children(`Sends your messages, answers and approved decisions to ${choice?.provider}.`)
        : h.span
            .class('settings-row-error')
            .attrs({ id: 'observer-model-detail', role: 'alert' })
            .children(
              choice
                ? 'Choose a thinking level that this model supports.'
                : `${observer.model} is unavailable. Choose another model.`,
            ),
    ),
    modelMenu(h, {
      key: 'observer-model-menu',
      labelledBy: 'observer-model',
      describedBy: 'observer-model-detail',
      models,
      accounts: [],
      chosen,
      summary: { ...modelSummary(chosen, 'Claude'), thinking: observer.thinking },
      open: model.open && editable,
      search: model.search,
      disabled: !editable || models.length === 0,
      side: 'bottom',
      align: 'end',
      picked: (settings) => {
        const next = chosenModel(models, { ...settings, speed: 'standard' }, null)

        return Message.PickedModel({ model: next.model, thinking: next.thinking })
      },
      requestedOpen: () => Message.OpenedMenu(),
      requestedClose: () => Message.ClosedMenu(),
      editedSearch: (text) => Message.EditedSearch({ text }),
    }),
  )
}

const enabledRow = (h: H, { observer, supported, editable }: View) =>
  switchRow(h, {
    id: 'observer-enabled',
    title: 'Suggest decisions',
    detail:
      'Review suggestions from the observer and your agent. Approved decisions guide chats and workers in the same project.',
    checked: observer.enabled,
    disabled: !editable || (!observer.enabled && !supported),
    toggled: (enabled) => Message.ToggledObserver({ enabled }),
  })

const configured = (draft: ObserverSettings) =>
  ConfigureObserver.make(draft).pipe(
    Command.match({
      onSuccess: () => Message.SavedSettings(),
      onFailure: ({ reason }) => Message.FailedSave({ reason }),
    }),
  )

const ExperimentalPageNoDeps = Html.component({
  name: 'ExperimentalPage',
  props: Schema.Struct({ live: Schema.Boolean, picker: ModelPreferences.fields.picker }),
  model: ExperimentalPageModel,
  message: Message,
  restore: false,
  queries: {
    choices: {
      query: GetObserverModels,
      args: ({ props }) => (props.live ? {} : undefined),
      restore: false,
    },
    settings: {
      query: GetObserverSettings,
      args: ({ props }) => (props.live ? {} : undefined),
      restore: false,
    },
  },
}).make({
  init: () => ({ open: false, search: '', draft: null, save: SettingSave.Idle() }),
  update: {
    OpenedMenu: ($) => $.evolve({ open: true, search: '' }),
    EditedSearch: ($, { text }) => $.evolve({ search: text }),
    PickedModel: ($, { model, thinking }) => {
      const view = observerView($.model, $.queries, $.props)
      const choice = view?.models.find(({ id }) => id === model)

      if (!view?.editable || !choice?.thinkingLevels.includes(thinking)) {
        return $.model
      }

      const { version } = $.model.draft ?? view.saved

      return $.evolve({
        draft: { version, observer: { ...view.observer, model, thinking } },
        save: SettingSave.Idle(),
      })
    },
    ClosedMenu: ($) => {
      const { draft } = $.model
      const view = observerView($.model, $.queries, $.props)

      if (!draft || !view?.editable || sameObserver(draft.observer, view.saved.observer)) {
        return $.evolve({ open: false, draft: null })
      }

      return $.evolve({ open: false, save: SettingSave.Saving() }).run(configured(draft))
    },
    ToggledObserver: ($, { enabled }) => {
      const view = observerView($.model, $.queries, $.props)

      if (!view?.editable || (enabled && !view.supported)) {
        return $.model
      }

      const { version } = $.model.draft ?? view.saved
      const draft = { version, observer: { ...view.observer, enabled } }

      return $.evolve({ open: false, draft, save: SettingSave.Saving() }).run(configured(draft))
    },
    SavedSettings: ($) => $.evolve({ draft: null, save: SettingSave.Saved() }),
    FailedSave: ($, { reason }) => $.evolve({ draft: null, save: SettingSave.Failed({ reason }) }),
  },
  view: (h, model) => {
    const { live } = h.props
    const { choices, settings } = h.queries
    const view = observerView(model, h.queries, h.props)

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Experimental'),
      BoardSection(h, { props: { live } }),
      h.section
        .class('settings-section')
        .attr('aria-labelledby', 'project-decisions')
        .children(
          savedSettingHeader(h, {
            id: 'project-decisions',
            title: 'Project decisions',
            subject,
            save: model.save,
            live,
            refreshing: view !== undefined && settings.waiting,
          }),
          view
            ? h.div
                .class('settings-rows')
                .children(enabledRow(h, view), observerRow(h, model, view))
            : unloadedSettings(
                h,
                subject,
                AsyncResult.isFailure(choices) || AsyncResult.isFailure(settings),
              ),
        ),
      DecisionUsageSummary(h, { props: { thread: null, live } }),
    )
  },
})

export const ExperimentalPage = ExperimentalPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetObserverModels.layer,
      GetObserverSettings.layer,
      ConfigureObserver.layer,
      GetObserverReport.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)

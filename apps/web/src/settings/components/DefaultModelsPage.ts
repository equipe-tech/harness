import type { ModelChoice, NewChat } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { SortableList } from 'effect/ui/kit'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon, providerIcon } from '#components/Icon'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { modelMenu } from '../../workspace/model-menu.ts'
import { chosenModel, modelSummary } from '../../workspace/model-settings.ts'
import type { ModelSettings } from '../../workspace/model-settings.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { movedItems } from '../item-order.ts'
import { addedModel, missingModels, preferredNewChat, removedModel } from '../model-preferences.ts'
import type { ModelPreferences } from '../model-preferences.ts'
import { Preferences } from '../preferences.ts'
import { NamingSection } from './NamingSection.ts'
import { reorderStatus } from './ReorderStatus.ts'

export const DefaultModelsPageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
})

export const DefaultModelsPageMessage = UiSchema.TaggedEnum({
  ChangedMenu: { open: Schema.Boolean },
  EditedSearch: { text: Schema.String },
  PickedDefault: { model: Schema.String, thinking: Schema.String, speed: Schema.String },
  Reordered: { ids: Schema.Array(Schema.String), from: Schema.Number, to: Schema.Number },
  Removed: { ids: Schema.Array(Schema.String), id: Schema.String },
  Added: { ids: Schema.Array(Schema.String), id: Schema.String },
})

type Message = typeof DefaultModelsPageMessage.Type

type H = Html.H<Message>

const withModels = (preferences: Preferences, models: Partial<ModelPreferences>) =>
  DefaultModelsPageEvents.RequestedPreferences({
    preferences: { ...preferences, models: { ...preferences.models, ...models } },
  })

const defaultSection = (
  h: H,
  data: NewChat,
  preferences: Preferences,
  menu: { readonly open: boolean; readonly search: string },
) => {
  const preferred = preferredNewChat(data, preferences.models)
  const chosen = chosenModel(preferred.models, preferred, null)

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'models-default')
    .children(
      h.h2.class('settings-section-title').attr('id', 'models-default').children('Default'),
      h.div.class('settings-rows').children(
        h.div.class('settings-row default-model-row').children(
          h.span.class('settings-row-title').children('Default model'),
          modelMenu(h, {
            key: 'default-model',
            models: preferred.models,
            accounts: [],
            chosen,
            summary: modelSummary(chosen, 'Codex'),
            open: menu.open,
            search: menu.search,
            disabled: false,
            side: 'bottom',
            align: 'end',
            picked: (settings: ModelSettings) => {
              const { model, thinking, speed } = chosenModel(preferred.models, preferred, settings)

              return DefaultModelsPageMessage.PickedDefault({ model, thinking, speed })
            },
            requestedOpen: () => DefaultModelsPageMessage.ChangedMenu({ open: true }),
            requestedClose: () => DefaultModelsPageMessage.ChangedMenu({ open: false }),
            editedSearch: (text) => DefaultModelsPageMessage.EditedSearch({ text }),
          }),
        ),
      ),
    )
}

const pickerRow = (
  h: H,
  list: Parameters<Parameters<typeof SortableList>[1]['view']>[0],
  model: ModelChoice,
  options: { readonly ids: ReadonlyArray<string>; readonly isDefault: boolean },
) =>
  list.item({ element: h.li.class('settings-row picker-row'), id: model.id }).children(
    list
      .handle({ element: h.button, id: model.id })
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'picker-handle')
      .attrs({ 'aria-label': `Reorder ${model.name}`, ...describedHint('Drag to reorder') })
      .children(icon(h, 'grip')),
    providerIcon(h, model.provider),
    h.span
      .class('picker-name')
      .children(
        h.span.class('settings-strong truncate').children(model.name),
        options.isDefault && h.span.class(badgeClass({ size: 'sm' })).children('Default'),
      ),
    options.ids.length > 1 &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'picker-remove')
        .attrs({ type: 'button', 'aria-label': `Remove ${model.name}`, ...describedHint('Remove') })
        .on('click', DefaultModelsPageMessage.Removed({ ids: options.ids, id: model.id }))
        .children(icon(h, 'remove')),
  )

const pickerSection = (h: H, data: NewChat, preferences: Preferences) => {
  const preferred = preferredNewChat(data, preferences.models)
  const shown = preferred.models
  const ids = shown.map(({ id }) => id)
  const missing = missingModels(data.models, preferences.models.picker)
  const defaultModel = chosenModel(shown, preferred, null).model

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'models-picker')
    .children(
      h.h2
        .class('settings-section-title')
        .attr('id', 'models-picker')
        .children('Your model picker'),
      h.div.class('settings-rows picker').children(
        SortableList(h, {
          key: 'model-picker',
          props: { items: ids },
          onEmit: ({ from, to }) => DefaultModelsPageMessage.Reordered({ ids, from, to }),
          view: (list) =>
            h.div.children(
              list
                .list(h.ul.class('picker-list').attr('aria-label', 'Models in your picker'))
                .children(
                  shown.map((model) =>
                    pickerRow(h, list, model, { ids, isDefault: model.id === defaultModel }),
                  ),
                ),
              list
                .status(h.div.class('visually-hidden'))
                .children(reorderStatus(list.announcement, data.models)),
            ),
        }),
        missing.length > 0 &&
          h.div.class('picker-add').children(
            h.p.class('picker-add-title').children('Add to your picker'),
            h.div.class('picker-chips').children(
              missing.map((model) =>
                h.button
                  .key(model.id)
                  .class('picker-chip')
                  .attrs({ type: 'button', 'aria-label': `Add ${model.name}` })
                  .on('click', DefaultModelsPageMessage.Added({ ids, id: model.id }))
                  .children(
                    providerIcon(h, model.provider),
                    h.span.children(model.name),
                    icon(h, 'plus'),
                  ),
              ),
            ),
          ),
      ),
    )
}

const queries = { newChat: { query: GetNewChat, args: () => ({}) } }

export const DefaultModelsPageNoDeps = Html.component({
  name: 'DefaultModelsPage',
  props: Schema.Struct({ live: Schema.Boolean, preferences: Preferences }),
  model: Schema.Struct({ open: Schema.Boolean, search: Schema.String }),
  message: DefaultModelsPageMessage,
  events: DefaultModelsPageEvents,
  queries,
}).make({
  init: () => ({ open: false, search: '' }),
  update: {
    ChangedMenu: ($, { open }) => $.evolve({ open, search: '' }),
    EditedSearch: ($, { text }) => $.evolve({ search: text }),
    PickedDefault: ($, picked) => $.emit(withModels($.props.preferences, { default: picked })),
    Reordered: ($, { ids, from, to }) =>
      $.emit(
        withModels($.props.preferences, {
          picker: movedItems($.props.preferences.models.picker, ids, from, to),
        }),
      ),
    Removed: ($, { ids, id }) => {
      const current = $.props.preferences.models.default

      return $.emit(
        withModels($.props.preferences, {
          picker: removedModel($.props.preferences.models.picker, ids, id),
          default: current?.model === id ? null : current,
        }),
      )
    },
    Added: ($, { ids, id }) =>
      $.emit(
        withModels($.props.preferences, {
          picker: addedModel($.props.preferences.models.picker, ids, id),
        }),
      ),
  },
  view: (h, model) => {
    const { newChat } = h.queries
    const { live, preferences } = h.props
    const current = AsyncResult.isSuccess(newChat) && !newChat.waiting ? newChat.value : undefined

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Default models'),
      current
        ? defaultSection(h, current, preferences, model)
        : h.p
            .class('settings-status')
            .attr('role', AsyncResult.isFailure(newChat) ? 'alert' : 'status')
            .children(
              AsyncResult.isFailure(newChat)
                ? 'Could not load models. Refresh to try again.'
                : 'Loading models…',
            ),
      NamingSection(h, { props: { live, picker: preferences.models.picker } }),
      current && pickerSection(h, current, preferences),
    )
  },
})

export const DefaultModelsPage = DefaultModelsPageNoDeps.pipe(
  Component.provide(GetNewChat.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)

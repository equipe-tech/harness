import type { NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { modelName, modelPicker } from '../../workspace/model-picker.ts'
import { pickerModels } from '../model-preferences.ts'

const inherit = 'Use conversation model'

type Choices = AsyncResult.AsyncResult<NewChat, WorkspaceError>

const modelHint = (choices: Choices) => {
  if (choices.waiting) {
    return 'Loading model choices…'
  }

  return AsyncResult.isFailure(choices)
    ? 'Could not load model choices.'
    : 'Used for automatic thread titles and suggested branch names.'
}

const savedLabel = (value: string | null, name: string | undefined, loaded: boolean) => {
  if (value === null) {
    return inherit
  }

  return name ?? (loaded ? `Unavailable: ${value}` : value)
}

export const namingModelRow = <M>(
  h: Html.H<M>,
  choices: Choices,
  value: string | null,
  options: {
    readonly picker: ReadonlyArray<string> | null
    readonly open: boolean
    readonly search: string
    readonly disabled: boolean
    readonly picked: (model: string | null) => M
    readonly changedOpen: (open: boolean) => M
    readonly editedSearch: (text: string) => M
  },
) => {
  const loaded = AsyncResult.isSuccess(choices)
  const catalog = loaded ? choices.value.models : []
  const saved = catalog.find(({ id }) => id === value)
  const disabled = options.disabled || (value === null && (choices.waiting || catalog.length === 0))

  return h.div.class('settings-row default-model-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').attr('id', 'naming-model').children('Naming model'),
        h.span
          .class('settings-row-detail')
          .attr('id', 'naming-model-detail')
          .children(modelHint(choices)),
      ),
    modelPicker(h, {
      key: 'naming-model',
      models: pickerModels(catalog, options.picker),
      value,
      inherit,
      modelsDisabled: choices.waiting,
      trigger: [
        saved && providerIcon(h, saved.provider),
        h.span
          .class('truncate')
          .children(savedLabel(value, saved && modelName(catalog, saved), loaded)),
      ],
      labelledBy: 'naming-model',
      describedBy: 'naming-model-detail',
      open: options.open && !disabled,
      search: options.search,
      disabled,
      side: 'bottom',
      align: 'end',
      picked: options.picked,
      requestedOpen: () => options.changedOpen(true),
      requestedClose: () => options.changedOpen(false),
      editedSearch: options.editedSearch,
    }),
  )
}

import type { NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { settingsSelect } from './SettingsSelect.ts'

const ModelSelect = makeSelect({ value: Schema.String })

type Choices = AsyncResult.AsyncResult<NewChat, WorkspaceError>

const modelHint = (choices: Choices) => {
  if (choices.waiting) {
    return 'Loading model choices…'
  }

  return AsyncResult.isFailure(choices)
    ? 'Could not load model choices.'
    : 'Used for automatic thread titles and suggested branch names.'
}

export const namingModelRow = <M>(
  h: Html.H<M>,
  choices: Choices,
  value: string | null,
  options: {
    readonly open: boolean
    readonly disabled: boolean
    readonly picked: (model: string | null) => M
    readonly changedOpen: (open: boolean) => M
  },
) => {
  const models = AsyncResult.isSuccess(choices) ? choices.value.models : []
  const missing = value !== null && !models.some(({ id }) => id === value)
  const disabled = options.disabled || (value === null && (choices.waiting || models.length === 0))

  return h.div.class('settings-row naming-model-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').attr('id', 'naming-model').children('Naming model'),
        h.span
          .class('settings-row-detail')
          .attr('id', 'naming-model-detail')
          .children(modelHint(choices)),
      ),
    settingsSelect(h, ModelSelect, {
      key: 'naming-model',
      labelledBy: 'naming-model',
      describedBy: 'naming-model-detail',
      open: options.open && !disabled,
      disabled,
      value: value ?? '',
      items: [
        { value: '', label: 'Use conversation model' },
        ...(missing
          ? [
              {
                value,
                label: AsyncResult.isSuccess(choices) ? `Unavailable: ${value}` : value,
                disabled: true,
              },
            ]
          : []),
        ...models.map(({ id, name, provider }) => ({
          value: id,
          label: `${provider}: ${name}`,
          disabled: choices.waiting,
        })),
      ],
      picked: (id) => options.picked(id === '' ? null : id),
      changedOpen: options.changedOpen,
    }),
  )
}

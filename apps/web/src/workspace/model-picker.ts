import type { ModelChoice } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Combobox } from 'effect/ui/kit'

import { icon, providerIcon } from '#components/Icon'

const inheritValue = 'inherit'
const modelValue = (id: string) => `model:${id}`

export type ModelAdding<M> = {
  readonly held: boolean
  readonly hold: (held: boolean) => M
  readonly add: (model: string) => M
}

type ModelPicker<M> = {
  readonly key: string
  readonly models: ReadonlyArray<ModelChoice>
  readonly value: string | null
  readonly selected?: ReadonlyArray<string> | undefined
  readonly adding?: ModelAdding<M> | undefined
  readonly title?: string | undefined
  readonly inherit?: string
  readonly modelsDisabled?: boolean
  readonly trigger: View.Children<M, never>
  readonly labelledBy?: string
  readonly describedBy?: string
  readonly details?: View.Content<M, never> | undefined
  readonly open: boolean
  readonly search: string
  readonly disabled: boolean
  readonly side: 'top' | 'bottom'
  readonly picked: (model: string | null) => M
  readonly requestedOpen: () => M
  readonly requestedClose: () => M
  readonly editedSearch: (text: string) => M
}

export const modelName = (
  models: ReadonlyArray<ModelChoice>,
  { name, provider }: Pick<ModelChoice, 'name' | 'provider'>,
) =>
  models.some((model) => model.name === name && model.provider !== provider)
    ? `${provider}: ${name}`
    : name

const pickerItems = <M>({ models, inherit, modelsDisabled }: ModelPicker<M>) => {
  const runs = models.filter((model, index) => models[index - 1]?.provider !== model.provider)
  const grouped = new Set(runs.map(({ provider }) => provider)).size === runs.length

  return [
    ...(inherit === undefined ? [] : [{ value: inheritValue, label: inherit }]),
    ...models.map((model) => ({
      value: modelValue(model.id),
      label: modelName(models, model),
      disabled: modelsDisabled,
      ...(grouped && { group: model.provider }),
    })),
  ]
}

const selectedValue = <M>({ value, inherit, selected }: ModelPicker<M>) => {
  if (selected !== undefined) {
    return { multiple: true, value: selected.map(modelValue) }
  }

  const inherited = inherit === undefined ? null : inheritValue

  return { value: value === null ? inherited : modelValue(value) }
}

const pressedValue = (
  value: string | ReadonlyArray<string> | null,
  selected: ReadonlyArray<string> = [],
) => {
  if (value === null || typeof value === 'string') {
    return value
  }

  const before = selected.map(modelValue)

  return (
    value.find((entry) => !before.includes(entry)) ?? before.find((entry) => !value.includes(entry))
  )
}

export const modelPicker = <M>(h: Html.H<M>, picker: ModelPicker<M>) => {
  const choices = new Map(picker.models.map((model) => [modelValue(model.id), model]))
  const { adding } = picker

  const modelOf = (value: unknown) => (typeof value === 'string' ? choices.get(value) : undefined)

  return Combobox(h, {
    key: picker.key,
    props: {
      side: picker.side,
      align: 'end',
      sideOffset: 8,
      open: picker.open,
      inputValue: picker.search,
      ...selectedValue(picker),
      items: pickerItems(picker),
      inputInPopup: true,
      autoHighlight: true,
      disabled: picker.disabled,
    },
    onEmit: {
      RequestedOpen: () => picker.requestedOpen(),
      RequestedClose: ({ reason }) =>
        reason === 'item-press' ? undefined : picker.requestedClose(),
      Picked: (picked) => {
        const value = pressedValue(picked.value, picker.selected)

        if (value === inheritValue) {
          return picker.picked(null)
        }

        const model = modelOf(value)

        return model && picker.picked(model.id)
      },
      RequestedInputValue: ({ inputValue }) => picker.editedSearch(inputValue),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(
            h.button.class('selector model-selector').attrs({
              type: 'button',
              title: picker.title,
              'aria-labelledby': picker.labelledBy,
              'aria-describedby': picker.describedBy,
            }),
          )
          .children(...picker.trigger),
        combobox.positioner(h.div.class('menu-positioner')).children(
          combobox.popup(h.div.class('model-menu')).children(
            h.div.class('menu menu-model').children(
              h.div.class('menu-search').children(
                icon(h, 'search'),
                combobox.input(
                  h.input.attrs({ spellcheck: 'false', placeholder: 'Search models' }).on(
                    'keydown',
                    ({ key, shift, composing }) => {
                      const model =
                        key === 'Enter' && shift && !composing
                          ? modelOf(combobox.highlighted)
                          : undefined

                      return model && adding?.add(model.id)
                    },
                    { preventDefault: true },
                  ),
                ),
              ),
              h.div.class('menu-divider'),
              combobox.empty(h.div.class('menu-empty')).children('No models match.'),
              combobox.list(h.div.class('menu-list')).children(
                ...combobox.groups.map((group) =>
                  combobox
                    .group({ element: h.div.class('menu-group'), group: group.key ?? '' })
                    .children(
                      group.key !== undefined &&
                        combobox
                          .groupLabel({
                            element: h.div.class('menu-group-label'),
                            group: group.key,
                          })
                          .children(group.key),
                      ...group.items.map(({ value, label }) => {
                        const model = choices.get(value)

                        return combobox
                          .item({ element: h.div.class('menu-item'), value })
                          .on('mousedown', ({ shift }) =>
                            adding && adding.held !== shift ? adding.hold(shift) : undefined,
                          )
                          .on('pointerleave', () => (adding?.held ? adding.hold(false) : undefined))
                          .children(
                            model && providerIcon(h, model.provider),
                            h.span.class('truncate').children(label),
                            combobox
                              .itemIndicator({ element: h.span.class('menu-check'), value })
                              ?.children(icon(h, 'check')),
                          )
                      }),
                    ),
                ),
              ),
            ),
            picker.details,
          ),
        ),
      ),
  })
}

import type { ModelChoice } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'
import { Combobox, RadioGroup, Switch } from 'effect/ui/kit'

import { icon, providerIcon } from '#components/Icon'

import { accountSummary, availabilitySummary } from './model-accounts.ts'
import type { PickerAccount } from './model-accounts.ts'
import type { ChosenModel, ModelSettings, ModelSummary } from './model-settings.ts'

const speedNames = new Map([
  ['fast', 'Fast mode'],
  ['ultrafast', 'Ultrafast'],
])

type ChipModel = Omit<ModelSummary, 'name'> & { readonly name?: string | undefined }

const modelChip = <M>(h: Html.H<M>, model: ChipModel) => [
  providerIcon(h, model.provider),
  h.span.class('truncate').children(model.name ?? model.model),
  h.span.class('muted').children(`\u00b7 ${model.thinking}`),
  model.speed !== 'standard' &&
    h.span
      .class('model-speed')
      .children(
        icon(h, 'bolt'),
        h.span.class('visually-hidden').children(speedNames.get(model.speed) ?? model.speed),
      ),
]

export const modelLabel = <M>(h: Html.H<M>, model: ChipModel) =>
  h.div.class('model-label').children(...modelChip(h, model))

const thinkingNames = new Map([
  ['off', 'Off'],
  ['minimal', 'Minimal'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max'],
])

const thinkingName = (level: string) => thinkingNames.get(level) ?? level

const speedRank = ['standard', 'fast', 'ultrafast']

const speedOptions = [
  { speed: 'fast', off: 'standard', label: 'Fast mode', cost: '1.5x speed · 2x usage' },
  { speed: 'ultrafast', off: 'fast', label: 'Ultrafast', cost: 'Up to 4.5x speed · 6x usage' },
]

const contextSize = new Intl.NumberFormat('en-US', { notation: 'compact' })

type Picked<M> = (change: Partial<ModelSettings>) => M

const changed =
  <M>(chosen: ChosenModel, picked: (settings: ModelSettings) => M): Picked<M> =>
  (change) =>
    picked({
      model: chosen.model,
      thinking: chosen.thinking,
      speed: chosen.speed,
      account: chosen.account,
      ...change,
    })

const modelFact = <M>(h: Html.H<M>, label: string, value: string) =>
  h.div.class('model-fact').children(h.dt(label), h.dd(value))

const thinkingControl = <M>(
  h: Html.H<M>,
  chosen: ChosenModel,
  levels: ReadonlyArray<string>,
  pick: Picked<M>,
) => {
  const index = levels.indexOf(chosen.thinking)
  const name = thinkingName(chosen.thinking)
  const fact = h.dl.class('model-facts').children(modelFact(h, 'Thinking', name))

  if (index < 0) {
    return h.div.class('model-thinking').children(
      fact,
      h.span
        .class('muted')
        .attr('role', 'status')
        .children('This account does not list this thinking level.'),
      h.div.class('model-account-options').children(
        ...levels.map((level) =>
          h.button
            .key(level)
            .class('menu-item')
            .attr('type', 'button')
            .on('click', () => pick({ thinking: level }))
            .children(`Use ${thinkingName(level)}`),
        ),
      ),
    )
  }

  if (levels.length === 1) {
    return fact
  }

  return h.div.class('model-thinking').children(
    fact,
    h.div.class('thinking-slider').children(
      ...levels.slice(0, index).map((level) => h.span.key(level).class('thinking-fill')),
      h.span.class('thinking-handle'),
      ...levels.slice(index + 1).map((level) => h.span.key(level).class('thinking-rest')),
      h.input
        .class('thinking-input')
        .attrs({
          type: 'range',
          min: '0',
          max: String(levels.length - 1),
          step: '1',
          'aria-label': 'Thinking',
          'aria-valuetext': name,
        })
        .value(String(index))
        .on('input', ({ value }) => {
          const level = levels[Number(value)]

          return level === undefined ? undefined : pick({ thinking: level })
        }),
    ),
  )
}

const speedSwitch = <M>(
  h: Html.H<M>,
  chosen: ChosenModel,
  option: (typeof speedOptions)[number],
  pick: Picked<M>,
) =>
  Switch(h, {
    props: { checked: speedRank.indexOf(chosen.speed) >= speedRank.indexOf(option.speed) },
    onToggle: ({ checked }) => pick({ speed: checked ? option.speed : option.off }),
    view: (parts) =>
      h.label
        .class('model-speed-option')
        .children(
          h.span
            .class('model-speed-text')
            .children(
              h.span.class('muted').children(option.label),
              h.span.class('model-speed-cost').children(option.cost),
            ),
          parts
            .root(h.button.class('switch').attr('type', 'button'))
            .children(parts.thumb(h.span.class('switch-thumb'))),
        ),
  })

const automaticAccount = ''

const accountHint = <M>(h: Html.H<M>, summary: string | undefined) =>
  summary && h.span.class('menu-meta model-quota').attr('title', summary).children(summary)

const accountControl = <M>(
  h: Html.H<M>,
  chosen: ChosenModel,
  accounts: ReadonlyArray<PickerAccount>,
  pick: Picked<M>,
) => {
  const options = [
    { value: automaticAccount, label: 'Automatic', summary: undefined },
    ...accounts.map((account) => ({
      value: account.id,
      label: account.label,
      summary: accountSummary(account, chosen.model),
    })),
  ]

  return RadioGroup(h, {
    props: {
      value: chosen.account ?? automaticAccount,
      items: options.map(({ value }) => ({ value })),
    },
    onEmit: {
      Picked: ({ value }) => pick({ account: value === automaticAccount ? null : value }),
    },
    view: (group) =>
      h.div.class('model-account').children(
        h.span.class('muted').children('Account'),
        group.root(h.div.class('model-account-options').attr('aria-label', 'Account')).children(
          ...options.map(({ value, label, summary }) =>
            group
              .radio({
                element: h.button.key(value).class('menu-item').attr('type', 'button'),
                value,
              })
              .children(
                h.span.class('truncate').children(label),
                accountHint(h, summary),
                group
                  .indicator({ element: h.span.class('menu-check'), value })
                  ?.children(icon(h, 'check')),
              ),
          ),
        ),
      ),
  })
}

const modelDetails = <M>(
  h: Html.H<M>,
  chosen: ChosenModel,
  choice: ModelChoice,
  accounts: ReadonlyArray<PickerAccount>,
  pick: Picked<M>,
) => {
  const connected = accounts.filter(({ provider }) => provider === choice.provider)
  const summary = availabilitySummary(connected, choice, chosen.account)

  return h.div
    .class('menu model-details')
    .children(
      h.div
        .class('model-details-header')
        .children(providerIcon(h, choice.provider), h.span.class('truncate').children(choice.name)),
      h.dl
        .class('model-facts')
        .children(
          choice.contextWindow !== undefined &&
            modelFact(h, 'Context window', contextSize.format(choice.contextWindow)),
          modelFact(h, 'Image input', choice.imageInput ? 'Yes' : 'No'),
          summary && modelFact(h, 'Quota', summary),
        ),
      h.div.class('menu-divider'),
      thinkingControl(h, chosen, choice.thinkingLevels, pick),
      ...speedOptions.flatMap((option) =>
        choice.speeds.includes(option.speed) ? [speedSwitch(h, chosen, option, pick)] : [],
      ),
      connected.length > 1 && h.div.class('menu-divider'),
      connected.length > 1 && accountControl(h, chosen, connected, pick),
    )
}

type ModelMenu<M> = {
  readonly key: string
  readonly models: ReadonlyArray<ModelChoice>
  readonly accounts: ReadonlyArray<PickerAccount>
  readonly chosen: ChosenModel
  readonly summary: ModelSummary
  readonly open: boolean
  readonly search: string
  readonly disabled: boolean
  readonly picked: (settings: ModelSettings) => M
  readonly requestedOpen: () => M
  readonly requestedClose: () => M
  readonly editedSearch: (text: string) => M
  readonly side?: 'top' | 'bottom'
  readonly align?: 'start' | 'end'
}

export const modelMenu = <M>(h: Html.H<M>, menu: ModelMenu<M>) => {
  const { models, chosen } = menu
  const pick = changed(chosen, menu.picked)

  const runs = models.filter((model, index) => models[index - 1]?.provider !== model.provider)
  const grouped = new Set(runs.map(({ provider }) => provider)).size === runs.length

  const items = models.map(({ id, name, provider }) => ({
    value: `model:${id}`,
    label: name,
    ...(grouped && { group: provider }),
  }))

  const modelOf = (value: string) => models.find(({ id }) => `model:${id}` === value)

  const summaryOf = (model: ModelChoice) => {
    const selected = chosen.choice?.provider === model.provider ? chosen.account : null

    return availabilitySummary(menu.accounts, model, selected)
  }

  return Combobox(h, {
    key: menu.key,
    props: {
      side: menu.side ?? 'top',
      align: menu.align ?? 'start',
      sideOffset: 8,
      open: menu.open,
      inputValue: menu.search,
      value: chosen.choice === undefined ? null : `model:${chosen.model}`,
      items,
      inputInPopup: true,
      autoHighlight: true,
      disabled: menu.disabled,
      placeholder: 'Search models',
    },
    onEmit: {
      RequestedOpen: () => menu.requestedOpen(),
      RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : menu.requestedClose()),
      Picked: ({ value }) =>
        typeof value === 'string' && value.startsWith('model:')
          ? pick({ model: value.slice('model:'.length) })
          : undefined,
      RequestedInputValue: ({ inputValue }) => menu.editedSearch(inputValue),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(h.button.class('selector model-selector').attr('type', 'button'))
          .children(...modelChip(h, menu.summary)),
        combobox.positioner(h.div.class('menu-positioner')).children(
          combobox.popup(h.div.class('model-menu')).children(
            h.div.class('menu menu-model').children(
              h.div
                .class('menu-search')
                .children(
                  icon(h, 'search'),
                  combobox.input(
                    h.input.attrs({ spellcheck: 'false', placeholder: 'Search models' }),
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
                        const model = modelOf(value)

                        return combobox
                          .item({ element: h.div.class('menu-item'), value })
                          .children(
                            model && providerIcon(h, model.provider),
                            h.span.class('truncate').children(label),
                            model && accountHint(h, summaryOf(model)),
                            combobox
                              .itemIndicator({ element: h.span.class('menu-check'), value })
                              ?.children(icon(h, 'check')),
                          )
                      }),
                    ),
                ),
              ),
            ),
            chosen.choice && modelDetails(h, chosen, chosen.choice, menu.accounts, pick),
          ),
        ),
      ),
  })
}

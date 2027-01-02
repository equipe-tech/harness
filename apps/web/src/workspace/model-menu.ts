import type { Quota } from '@harness/contracts/provider-quota'
import type { ModelChoice, ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { RadioGroup, Switch } from 'effect/ui/kit'

import { icon, providerIcon } from '#components/Icon'

import { quotaResetTitle, quotaWindowName } from '../settings/quota-window.ts'
import { compact, usageLevel, usageRing } from './components/UsageMeter.ts'
import { accountSummary, availabilitySummary } from './model-accounts.ts'
import type { PickerAccount } from './model-accounts.ts'
import { shortModelName } from './model-name.ts'
import { modelPicker } from './model-picker.ts'
import type { ModelAdding } from './model-picker.ts'
import type { ChosenModel, ModelSettings, ModelSummary } from './model-settings.ts'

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

type ChipModel = Omit<ModelSummary, 'name'> & { readonly name?: string | undefined }

const quotaTitle = ({ usedPercent, window, resetsAt }: Quota) =>
  [`${usedPercent}% of the ${quotaWindowName(window)} used`, quotaResetTitle(resetsAt)]
    .filter(Boolean)
    .join(' · ')

const modelQuota = <M>(h: Html.H<M>, quota: Quota) =>
  h.span
    .class('model-usage')
    .attrs({ title: quotaTitle(quota), 'data-level': usageLevel(quota.usedPercent) })
    .children(
      usageRing(h, quota.usedPercent),
      h.span.class('visually-hidden').children('Quota '),
      h.span.class('model-usage-percent').children(`${quota.usedPercent}%`),
    )

const modelChip = <M>(h: Html.H<M>, model: ChipModel, quota: Quota | undefined) => [
  providerIcon(h, model.provider),
  h.span.class('truncate').children(shortModelName(model.name ?? model.model)),
  h.span.class('model-effort').children(thinkingName(model.thinking).toLowerCase()),
  model.speed !== 'standard' &&
    h.span
      .class('model-speed')
      .children(
        icon(h, 'bolt'),
        h.span
          .class('visually-hidden')
          .children(speedOptions.find(({ speed }) => speed === model.speed)?.label ?? model.speed),
      ),
  quota && modelQuota(h, quota),
]

export const modelLabel = <M>(h: Html.H<M>, model: ChipModel, quota?: Quota) =>
  h.div.class('model-label').children(...modelChip(h, model, quota))

export const threadModelLabel = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  modelLabel(h, thread, thread.meters?.quota)

const speedRank = ['standard', 'fast', 'ultrafast']

const speedOptions = [
  { speed: 'fast', off: 'standard', label: 'Fast mode', cost: '1.5x speed · 2x usage' },
  { speed: 'ultrafast', off: 'fast', label: 'Ultrafast', cost: 'Up to 4.5x speed · 6x usage' },
]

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
            modelFact(h, 'Context window', compact.format(choice.contextWindow)),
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
  readonly fanout?: {
    readonly trigger: View.Children<M, never> | undefined
    readonly title: string
    readonly selected: ReadonlyArray<string>
  }
  readonly adding?: ModelAdding<M>
  readonly pickedModel?: (model: string) => M
  readonly key: string
  readonly models: ReadonlyArray<ModelChoice>
  readonly accounts: ReadonlyArray<PickerAccount>
  readonly chosen: ChosenModel
  readonly summary: ModelSummary
  readonly quota?: Quota | undefined
  readonly open: boolean
  readonly search: string
  readonly disabled: boolean
  readonly picked: (settings: ModelSettings) => M
  readonly requestedOpen: () => M
  readonly requestedClose: () => M
  readonly editedSearch: (text: string) => M
  readonly side?: 'top' | 'bottom'
}

export const modelMenu = <M>(h: Html.H<M>, menu: ModelMenu<M>) => {
  const { models, chosen, fanout, pickedModel } = menu
  const pick = changed(chosen, menu.picked)

  return modelPicker(h, {
    key: menu.key,
    models,
    value: chosen.choice === undefined ? null : chosen.model,
    selected: fanout?.selected,
    title: fanout?.title,
    adding: menu.adding,
    trigger: fanout?.trigger ?? modelChip(h, menu.summary, menu.quota),
    details: chosen.choice && modelDetails(h, chosen, chosen.choice, menu.accounts, pick),
    open: menu.open,
    search: menu.search,
    disabled: menu.disabled,
    side: menu.side ?? 'top',
    picked: (model) =>
      model !== null && pickedModel ? pickedModel(model) : pick(model === null ? {} : { model }),
    requestedOpen: menu.requestedOpen,
    requestedClose: menu.requestedClose,
    editedSearch: menu.editedSearch,
  })
}

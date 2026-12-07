import type { ModelChoice, NewChat as NewChatData } from '@harness/contracts/workspace-rpc'
import { Combobox, Switch } from 'effect/ui/kit'

import { icon, providerIcon } from '#components/Icon'

import { modelSummary } from './components/Composer.ts'
import { placement } from './new-chat-menus.ts'
import type { H } from './new-chat-menus.ts'
import { NewChatMessage, menuEvents, menuState, modelSettings } from './new-chat-state.ts'
import type { ChosenModel, ModelSettings, NewChatModel } from './new-chat-state.ts'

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

const pickedSettings = (chosen: ChosenModel, change: Partial<ModelSettings>) =>
  NewChatMessage.PickedModelSettings({
    settings: { model: chosen.model, thinking: chosen.thinking, speed: chosen.speed, ...change },
  })

const modelFact = (h: H, label: string, value: string) =>
  h.div.class('model-fact').children(h.dt(label), h.dd(value))

const thinkingControl = (h: H, chosen: ChosenModel, levels: ReadonlyArray<string>) => {
  const index = Math.max(0, levels.indexOf(chosen.thinking))
  const name = thinkingName(chosen.thinking)

  return h.div.class('model-thinking').children(
    h.dl.class('model-facts').children(modelFact(h, 'Thinking', name)),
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

          return level === undefined ? undefined : pickedSettings(chosen, { thinking: level })
        }),
    ),
  )
}

const speedSwitch = (h: H, chosen: ChosenModel, option: (typeof speedOptions)[number]) =>
  Switch(h, {
    props: { checked: speedRank.indexOf(chosen.speed) >= speedRank.indexOf(option.speed) },
    onToggle: ({ checked }) =>
      pickedSettings(chosen, { speed: checked ? option.speed : option.off }),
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

const modelDetails = (h: H, chosen: ChosenModel, choice: ModelChoice) =>
  h.div
    .class('menu model-details')
    .children(
      h.div
        .class('model-details-header')
        .children(providerIcon(h, choice.provider), h.span.class('truncate').children(choice.name)),
      h.dl
        .class('model-facts')
        .children(
          modelFact(h, 'Context window', contextSize.format(choice.contextWindow)),
          modelFact(h, 'Image input', choice.imageInput ? 'Yes' : 'No'),
        ),
      h.div.class('menu-divider'),
      choice.thinkingLevels.length > 1
        ? thinkingControl(h, chosen, choice.thinkingLevels)
        : h.dl
            .class('model-facts')
            .children(modelFact(h, 'Thinking', thinkingName(chosen.thinking))),
      ...speedOptions.flatMap((option) =>
        choice.speeds.includes(option.speed) ? [speedSwitch(h, chosen, option)] : [],
      ),
    )

export const modelMenu = (h: H, data: NewChatData, model: NewChatModel, chosen: ChosenModel) => {
  const state = menuState(model, 'Model')

  const items = data.models.map(({ id, name, provider }) => ({
    value: `model:${id}`,
    label: name,
    group: provider,
  }))

  const providerOf = (value: string) =>
    data.models.find(({ id }) => `model:${id}` === value)?.provider

  return Combobox(h, {
    key: 'model',
    props: {
      ...placement,
      open: state.open,
      inputValue: state.search,
      value: chosen.choice === undefined ? null : `model:${chosen.model}`,
      items,
      inputInPopup: true,
      autoHighlight: true,
      placeholder: 'Search models',
    },
    onEmit: {
      ...menuEvents('Model', (value) =>
        value?.startsWith('model:')
          ? pickedSettings(chosen, { model: value.slice('model:'.length) })
          : NewChatMessage.RequestedCloseMenu({ menu: 'Model' }),
      ),
      RequestedClose: ({ reason }) =>
        reason === 'item-press' ? undefined : NewChatMessage.RequestedCloseMenu({ menu: 'Model' }),
    },
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(h.button.class('selector model-selector').attr('type', 'button'))
          .children(...modelSummary(h, modelSettings(data, chosen))),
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
                        const provider = providerOf(value)

                        return combobox
                          .item({ element: h.div.class('menu-item'), value })
                          .children(
                            provider && providerIcon(h, provider),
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
            chosen.choice && modelDetails(h, chosen, chosen.choice),
          ),
        ),
      ),
  })
}

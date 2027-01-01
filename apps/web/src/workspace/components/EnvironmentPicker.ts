import { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { environmentGlyph, environmentState } from '../environments.ts'
import { choiceMenu, choiceSections } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'
import { contextLabel } from './ComposerContext.ts'

const EnvironmentPickerMessage = UiSchema.TaggedEnum({
  ChangedMenu: { open: Schema.Boolean },
  PickedEnvironment: { id: Schema.String },
  ClickedConnect: { id: Schema.String },
  ClickedRefresh: {},
})

const EnvironmentPickerEvents = UiSchema.TaggedEnum({
  Chose: { id: Schema.String },
  RequestedConnection: { id: Schema.String },
  RequestedRefresh: {},
})

const EnvironmentPickerProps = Schema.Struct({
  active: Schema.String,
  entries: Schema.Array(
    Schema.Struct({ ...DesktopNodeState.fields, id: Schema.String, name: Schema.String }),
  ),
})

type Props = typeof EnvironmentPickerProps.Type

type Message = typeof EnvironmentPickerMessage.Type

const environmentChoices = ({ active, entries }: Props) =>
  entries.map((entry): Choice<Message> => ({
    value: `environment:${entry.id}`,
    label: entry.name,
    icon: entry.id === active ? 'check' : environmentGlyph(entry.id),
    detail: environmentState(entry),
    message: EnvironmentPickerMessage.PickedEnvironment({ id: entry.id }),
  }))

const connectionChoices = (
  current: Props['entries'][number] | undefined,
): ReadonlyArray<Choice<Message>> => [
  ...(current === undefined || !['Offline', 'Unavailable', 'Revalidate'].includes(current.state)
    ? []
    : [
        {
          value: 'connect',
          label: `Reconnect ${current.name}`,
          icon: 'retry' as const,
          message: EnvironmentPickerMessage.ClickedConnect({ id: current.id }),
        },
      ]),
  {
    value: 'refresh',
    label: 'Refresh environments',
    icon: 'retry',
    message: EnvironmentPickerMessage.ClickedRefresh(),
  },
]

export const EnvironmentPicker = Html.component({
  name: 'EnvironmentPicker',
  props: EnvironmentPickerProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: EnvironmentPickerMessage,
  events: EnvironmentPickerEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    ChangedMenu: ($, { open }) => $.evolve({ open }),
    PickedEnvironment: ($, { id }) =>
      id === $.props.active
        ? $.evolve({ open: false })
        : $.evolve({ open: false }).emit(EnvironmentPickerEvents.Chose({ id })),
    ClickedConnect: ($, { id }) =>
      $.evolve({ open: false }).emit(EnvironmentPickerEvents.RequestedConnection({ id })),
    ClickedRefresh: ($) =>
      $.evolve({ open: false }).emit(EnvironmentPickerEvents.RequestedRefresh()),
  },
  view: (h, { open }) => {
    const { active, entries } = h.props
    const current = entries.find(({ id }) => id === active)
    const name = current?.name ?? 'Unknown environment'
    const state = current?.state === 'Online' ? undefined : current && environmentState(current)

    return choiceMenu(h, {
      key: 'environment',
      open,
      label: `Choose environment: ${[name, state].filter(Boolean).join(', ')}`,
      look: 'selector environment-context',
      wrapperClass: 'selector-menu',
      menuClass: 'environment-menu',
      side: 'top',
      align: 'start',
      sideOffset: 8,
      content: contextLabel(h, environmentGlyph(active), name, state),
      choices: choiceSections([environmentChoices(h.props), connectionChoices(current)]),
      changed: (next) => EnvironmentPickerMessage.ChangedMenu({ open: next }),
    })
  },
})

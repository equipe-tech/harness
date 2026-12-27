import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { enteredRow, hasDrawerChoice, typedAhead } from './components/ComposerDrawer.ts'
import type { ShownRow } from './components/ComposerDrawer.ts'
import { commandMessage } from './composer-commands.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  withoutTriggerText,
  withTriggerChip,
} from './composer-trigger.ts'
import { NewChatDef, shownProject } from './new-chat-definition.ts'
import type { NewChatUpdate } from './new-chat-definition.ts'
import { newChatCommands, newChatDrawer, newChatMentionScope } from './new-chat-state.ts'

export const requestedOpenMenu = NewChatDef.update('RequestedOpenMenu', ($, { menu }) =>
  $.evolve({ open: menu, search: '' }),
)

const mentionScopeOf = ($: NewChatUpdate) =>
  newChatMentionScope($.queries.workspace, shownProject($), $.props)

const currentDrawer = ($: NewChatUpdate, files: typeof $.queries.files = $.queries.files) =>
  newChatDrawer($.model, files, $.queries.skills, $.props.skillsInSlashMenu, mentionScopeOf($))

export const ranCommand = NewChatDef.update('RanCommand', ($, choice) => {
  if (!hasDrawerChoice(currentDrawer($), choice)) {
    return $.model
  }

  const { trigger } = $.model
  const message = commandMessage(newChatCommands, $.model, choice.name)
  const kept = trigger._tag === 'Open' ? withoutTriggerText($.model.message, trigger) : undefined

  return kept === undefined || message === undefined
    ? $.model
    : $.combine(
        ($) => $.evolve({ message: kept, trigger: closedTrigger }),
        ($) => requestedOpenMenu($, message),
      )
})

const placedMention = NewChatDef.update('PickedMention', ($, { label, target }) => {
  const { trigger } = $.model

  return trigger._tag !== 'Open'
    ? $.model
    : $.evolve({
        message: withTriggerChip($.model.message, trigger, { label, target }),
        trigger: closedTrigger,
      })
})

export const pickedMention = NewChatDef.update('PickedMention', ($, choice) =>
  hasDrawerChoice(currentDrawer($), choice) ? placedMention($, choice) : $.model,
)

export const highlightedDrawerRow = NewChatDef.update(
  'HighlightedDrawerRow',
  ($, { row, trigger }) =>
    Equal.equals($.model.trigger, trigger) && currentDrawer($)?.rows.some(({ key }) => key === row)
      ? $.evolve({ trigger: highlightedRow(trigger, row) })
      : $.model,
)

export const closedDrawer = NewChatDef.update('ClosedDrawer', ($, { trigger }) =>
  Equal.equals($.model.trigger, trigger)
    ? $.evolve({ trigger: dismissedTrigger(trigger) })
    : $.model,
)

export const enteredChoice = ($: NewChatUpdate, shown: typeof ShownRow.Type | null) => {
  const { trigger } = $.model

  const ahead = trigger._tag === 'Open' && typedAhead(shown, trigger)
  const drawer = currentDrawer($, ahead ? AsyncResult.initial(true) : $.queries.files)

  const entered = drawer && enteredRow(drawer, shown)

  if (entered === undefined) {
    return undefined
  }

  if (entered !== 'Wait' && entered._tag === 'RanCommand') {
    return ahead ? $.model : ranCommand($, entered)
  }

  return entered !== 'Wait' && entered._tag === 'PickedMention'
    ? placedMention($, entered)
    : $.model
}

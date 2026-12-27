import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { enteredRow, hasDrawerChoice, typedAhead } from './components/ComposerDrawer.ts'
import type { ShownRow } from './components/ComposerDrawer.ts'
import { commandMessage } from './composer-commands.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  nextTrigger,
  withoutTriggerText,
  withTriggerChip,
} from './composer-trigger.ts'
import type { Caret } from './composer-trigger.ts'
import type { MessageDraft } from './message-draft.ts'
import { NewChatDef, shownProject } from './new-chat-definition.ts'
import type { NewChatUpdate } from './new-chat-definition.ts'
import { newChatCommands, newChatDrawer, newChatMentionScope } from './new-chat-state.ts'
import { namesMention } from './worker-mentions.ts'

export const requestedOpenMenu = NewChatDef.update('RequestedOpenMenu', ($, { menu }) =>
  $.evolve({ open: menu, search: '' }),
)

const mentionScopeOf = ($: NewChatUpdate) =>
  newChatMentionScope($.queries.workspace, shownProject($), $.props)

const currentDrawer = ($: NewChatUpdate, files: typeof $.queries.files = $.queries.files) =>
  newChatDrawer($.model, files, $.queries.skills, $.props.skillsInSlashMenu, mentionScopeOf($))

export const movedTo = ($: NewChatUpdate, message: MessageDraft, caret: Caret) =>
  nextTrigger($.model.trigger, message, caret, (query) =>
    namesMention({ workers: [], scope: mentionScopeOf($) }, query),
  )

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

export const pickedMention = NewChatDef.update('PickedMention', ($, choice) => {
  const { trigger } = $.model
  const { label, target } = choice

  return trigger._tag !== 'Open' || !hasDrawerChoice(currentDrawer($), choice)
    ? $.model
    : $.evolve({
        message: withTriggerChip($.model.message, trigger, { label, target }),
        trigger: closedTrigger,
      })
})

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
    ? pickedMention($, entered)
    : $.model
}

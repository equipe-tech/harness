import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { ChatWidth, ComposerStyle, FollowUp, Preferences, WorkDisplay } from '../preferences.ts'
import { rowText } from './RowText.ts'
import { segments } from './Segments.ts'
import { settingsSection } from './SettingsSection.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'
import { workDisplaySection } from './WorkDisplaySection.ts'

export const ChatPageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
})

const ChatPageMessage = UiSchema.TaggedEnum({
  ChangedWidthMenu: { open: Schema.Boolean },
  PickedChatWidth: { chatWidth: ChatWidth },
  PickedWorkDisplay: { workDisplay: WorkDisplay },
  PickedComposerStyle: { composerStyle: ComposerStyle },
  ToggledSkills: { skillsInSlashMenu: Schema.Boolean },
  PickedFollowUp: { followUp: FollowUp },
  ToggledEscape: { escapeStopsRun: Schema.Boolean },
})

const ChatWidthSelect = makeSelect({ value: ChatWidth })

const widths = ChatWidth.literals.map((value) => ({ value, label: value }))

const composerStyles = segments(
  ComposerStyle,
  'Composer style',
  (composerStyle): typeof ChatPageMessage.Type =>
    ChatPageMessage.PickedComposerStyle({ composerStyle }),
)

const changed = (preferences: Preferences, change: Partial<Preferences>) =>
  ChatPageEvents.RequestedPreferences({ preferences: { ...preferences, ...change } })

const followUps = segments(
  FollowUp,
  'While the agent works',
  (followUp): typeof ChatPageMessage.Type => ChatPageMessage.PickedFollowUp({ followUp }),
)

export const ChatPage = Html.component({
  name: 'ChatPage',
  props: Schema.Struct({ preferences: Preferences }),
  model: Schema.Struct({ widthMenu: Schema.Boolean }),
  message: ChatPageMessage,
  events: ChatPageEvents,
}).make({
  init: () => ({ widthMenu: false }),
  update: {
    ChangedWidthMenu: ($, { open }) => $.evolve({ widthMenu: open }),
    PickedChatWidth: ($, { chatWidth }) =>
      $.evolve({ widthMenu: false }).emit(changed($.props.preferences, { chatWidth })),
    PickedWorkDisplay: ($, { workDisplay }) =>
      $.emit(changed($.props.preferences, { workDisplay })),
    PickedComposerStyle: ($, { composerStyle }) =>
      $.emit(changed($.props.preferences, { composerStyle })),
    ToggledSkills: ($, { skillsInSlashMenu }) =>
      $.emit(changed($.props.preferences, { skillsInSlashMenu })),
    PickedFollowUp: ($, { followUp }) => $.emit(changed($.props.preferences, { followUp })),
    ToggledEscape: ($, { escapeStopsRun }) =>
      $.emit(changed($.props.preferences, { escapeStopsRun })),
  },
  view: (h, { widthMenu }) => {
    const { preferences } = h.props

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Chat'),
      settingsSection(
        h,
        { id: 'settings-conversation', title: 'Conversation' },
        h.div.class('settings-rows').children(
          settingsSelectRow(h, 'Chat width', ChatWidthSelect, {
            key: 'chat-width',
            open: widthMenu,
            value: preferences.chatWidth,
            items: widths,
            picked: (chatWidth) => ChatPageMessage.PickedChatWidth({ chatWidth }),
            changedOpen: (open) => ChatPageMessage.ChangedWidthMenu({ open }),
          }),
        ),
      ),
      workDisplaySection(h, preferences.workDisplay, (workDisplay) =>
        ChatPageMessage.PickedWorkDisplay({ workDisplay }),
      ),
      settingsSection(
        h,
        { id: 'settings-composer', title: 'Composer' },
        h.div.class('settings-rows').children(
          h.div
            .class('settings-row')
            .children(
              h.span
                .class('settings-row-title')
                .attr('id', 'composer-style')
                .children('Composer style'),
              composerStyles(h, preferences.composerStyle),
            ),
          h.div.class('settings-row').children(
            rowText(h, {
              id: 'follow-up',
              title: 'While the agent works',
              detail:
                'Enter interrupts the agent with your message or queues it for the next turn. Press ⌘ Enter or Ctrl Enter to do the opposite once.',
            }),
            followUps(h, preferences.followUp),
          ),
          switchRow(h, {
            id: 'skills-in-slash-menu',
            title: 'Show skills in slash menu',
            detail: 'Also list skills in the / menu. Type $ to list only skills.',
            checked: preferences.skillsInSlashMenu,
            toggled: (skillsInSlashMenu) => ChatPageMessage.ToggledSkills({ skillsInSlashMenu }),
          }),
          switchRow(h, {
            id: 'escape-stops-run',
            title: 'Esc stops the running agent',
            detail:
              'Press Esc in the composer, or outside any field, to stop the run of the open thread.',
            checked: preferences.escapeStopsRun,
            toggled: (escapeStopsRun) => ChatPageMessage.ToggledEscape({ escapeStopsRun }),
          }),
        ),
      ),
    )
  },
})

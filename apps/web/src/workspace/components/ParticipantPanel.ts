import { InputId, ThreadId } from '@harness/contracts/ids'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { FocusField, inputClass } from '#components/Input'
import { ReturnFocus } from '#components/ReturnFocus'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { ParticipantScope } from '../../app-participant-watch.ts'
import type { RoomPart } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import {
  addingFailureText,
  collaborationOff,
  deniedText,
  recipientBlockText,
  textProblemText,
} from '../participant-text.ts'
import { formLocked, formTitle, recipientBlock, recipientOf, textProblem } from '../participants.ts'
import type { Participant, ParticipantForm, RecipientBlock } from '../participants.ts'
import { activityAge, waitText } from '../thread-summary.ts'
import { composerFrame } from './Composer.ts'
import { collaborationHint, participantLog } from './ParticipantLog.ts'
import { ThreadModelMenu } from './ThreadModelMenu.ts'

export const ParticipantsHeading = Html.ref('ParticipantsHeading', 'h2')

export const ParticipantField = Html.ref('ParticipantField', 'textarea')

const offlineHint = 'Waiting for the connection'

const freshThread = () => ThreadId.make(crypto.randomUUID())

const returnsFocus = ReturnFocus({
  container: '.participants',
  target: '.message-field, .participant-heading',
})

const returnsToHeading = ReturnFocus({
  container: '.participants',
  target: '.participant-heading',
})

const summaryTime = (summary: ThreadSummary | undefined, now: number | null) => {
  if (!summary) {
    return undefined
  }

  const label = waitText(summary) ?? threadStatusLabel[summary.status]

  return summary.lastActivityAt === null || now === null || summary.status === 'Running'
    ? label
    : `${label} · ${activityAge(summary.lastActivityAt, now)}`
}

const participantRow = (
  h: H,
  { conversation }: ParticipantScope,
  { id, title, summary }: Participant,
  selected: boolean,
  now: number | null,
) => {
  const time = summaryTime(summary, now)

  return h.li
    .key(id)
    .class('participant-row')
    .children(
      h.button
        .class('worker-row')
        .attrs({
          type: 'button',
          title,
          'aria-pressed': `${selected}`,
          'aria-label': `Message ${title}${time === undefined ? '' : `, ${time}`}`,
        })
        .on('click', AppMessage.PickedRecipient({ conversation, participant: id }))
        .children(
          threadStatus(h, summary?.status ?? 'Idle'),
          h.span.class('thread-title').children(title),
          time !== undefined && h.span.class('worker-age').children(time),
        ),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', ...namedHint(`Open ${title}`) })
        .disabled(summary === undefined)
        .on('click', AppMessage.PickedThread({ id }))
        .children(icon(h, 'outgoing')),
    )
}

const submitLabel = (form: ParticipantForm) => {
  if (form.status === 'Saving' || form.status === 'Sending') {
    return 'Adding…'
  }

  return form.status === 'Failed' ? 'Try again' : 'Add participant'
}

const participantForm = (
  h: H,
  scope: ParticipantScope,
  form: ParticipantForm,
  { modelMenu, preferences }: AppModel,
): RoomPart => {
  const { conversation, view } = scope
  const { id, title, settings, status, reason } = form
  const locked = formLocked(form)
  const sending = status === 'Saving' || status === 'Sending'
  const hint = collaborationHint(scope)
  const { model, thinking, speed, account, provider } = settings

  return h.form
    .key(`form-${id}`)
    .class('participant-form')
    .attr('aria-label', 'New participant')
    .on('submit', AppMessage.SubmittedParticipant({ conversation }))
    .children(
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({
          type: 'text',
          'aria-label': 'Participant name',
          maxlength: String(threadTitleLimit),
          readonly: locked ? '' : undefined,
        })
        .value(title)
        .on('input', ({ value }) =>
          AppMessage.EditedParticipantTitle({ conversation, title: value }),
        )
        .onMount(FocusField()),
      h.div.class('participant-form-controls').children(
        ThreadModelMenu(h, {
          key: `model-${id}`,
          props: {
            id,
            provider,
            model,
            thinking,
            speed,
            ...(account && { account }),
            editable: !locked,
            open: modelMenu === id,
            unsent: true,
            picker: preferences.models.picker,
          },
          onEmit: {
            PickedUnsent: (settings) =>
              AppMessage.PickedParticipantSettings({ conversation, settings }),
            ChangedSave: () => undefined,
            RequestedOpen: ({ open }) => AppMessage.ChangedModelMenu({ id, open }),
          },
        }),
        h.div.class('participant-form-actions').children(
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attr('type', 'button')
            .disabled(sending)
            .onMount(returnsFocus)
            .on('click', AppMessage.CancelledParticipant({ conversation }))
            .children('Cancel'),
          h.button
            .class(buttonClass({ size: 'xs' }))
            .attrs({
              type: 'submit',
              'aria-disabled': sending ? 'true' : undefined,
              ...describedHint(hint),
            })
            .disabled(hint !== undefined || formTitle(form) === undefined)
            .onMount(returnsFocus)
            .children(submitLabel(form)),
        ),
      ),
      reason !== null &&
        h.p
          .class('environment-alert')
          .attr('role', 'alert')
          .children(
            reason === 'Unauthorized' ? deniedText(view.collaboration) : addingFailureText(reason),
          ),
    )
}

const roster = (
  h: H,
  scope: ParticipantScope,
  recipient: Participant | undefined,
  state: AppModel,
): RoomPart => {
  const { conversation, participants, draft } = scope
  const hint = collaborationHint(scope)

  return h.section
    .class('participant-roster')
    .attr('aria-label', 'Participants in this conversation')
    .children(
      h.div.class('participant-title').children(
        h.h2
          .ref(ParticipantsHeading)
          .class('participant-heading')
          .attr('tabindex', '-1')
          .children('Participants'),
        draft.form === null &&
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attrs({
              type: 'button',
              ...describedHint(hint),
            })
            .disabled(hint !== undefined)
            .on('click', () =>
              AppMessage.OpenedParticipantForm({ conversation, id: freshThread() }),
            )
            .children(icon(h, 'plus'), 'Add participant'),
      ),
      participants.length > 0 &&
        h.ul.children(
          participants.map((participant) =>
            participantRow(
              h,
              scope,
              participant,
              participant.id === recipient?.id,
              state.sidebarNow,
            ),
          ),
        ),
      draft.form && participantForm(h, scope, draft.form, state),
    )
}

const settingsLink = (h: H) =>
  h.button
    .class(buttonClass({ variant: 'link', size: 'xs' }))
    .attr('type', 'button')
    .on('click', AppMessage.PickedSetting({ area: 'Threads', target: 'thread-collaboration' }))
    .children('Open settings')

const missingRecipient = ({ participants }: ParticipantScope) =>
  participants.length === 0
    ? 'Add a participant to send this message'
    : 'Choose who receives this message'

const recipientLine = (
  h: H,
  scope: ParticipantScope,
  recipient: Participant | undefined,
  block: RecipientBlock | undefined,
) => {
  if (!recipient) {
    return h.span.children(`${missingRecipient(scope)}.`)
  }

  const { id, title } = recipient

  return [
    h.span
      .class('participant-recipient')
      .children(block ? recipientBlockText[block](title) : `To ${title}`),
    (block === 'Question' || block === 'Paused') &&
      h.button
        .class(buttonClass({ variant: 'link', size: 'xs' }))
        .attr('type', 'button')
        .on('click', AppMessage.PickedThread({ id }))
        .children('Open thread'),
  ]
}

const sendHint = (
  scope: ParticipantScope,
  recipient: Participant | undefined,
  block: RecipientBlock | undefined,
) => {
  const { live, draft, view } = scope

  if (!live) {
    return offlineHint
  }

  if (view.rosterOnly) {
    return 'Loading messages'
  }

  if (draft.outgoing) {
    return draft.outgoing.status === 'Failed'
      ? 'Try the last message again first'
      : 'Sending the last message'
  }

  if (!recipient) {
    return missingRecipient(scope)
  }

  return block && recipientBlockText[block](recipient.title)
}

const participantComposer = (
  h: H,
  scope: ParticipantScope,
  recipient: Participant | undefined,
): RoomPart => {
  const { conversation, draft, view } = scope
  const block = recipient && recipientBlock(recipient, view, scope.draft)
  const problem = textProblem(draft.text)
  const hint = sendHint(scope, recipient, block)
  const off = !view.collaboration
  const label = recipient ? `Message ${recipient.title}` : 'Message a participant'
  const line = h.id('participant-recipient')

  const submit = () =>
    AppMessage.SubmittedParticipantMessage({
      conversation,
      inputId: InputId.make(crypto.randomUUID()),
    })

  return h.div.class('room-compose').children(
    composerFrame(h, {
      label: 'Message to a participant',
      live: true,
      disabled: off,
      notice: off ? collaborationOff : textProblemText(problem),
      noticeAction: off ? settingsLink(h) : undefined,
      drawer: undefined,
      submit,
      raised: [
        h.div.class('composer-row').children(
          h.textarea
            .key(conversation)
            .ref(ParticipantField)
            .class('message-field participant-field')
            .attrs({
              rows: '1',
              placeholder: label,
              'aria-label': label,
              'aria-describedby': line,
              readonly: off ? '' : undefined,
            })
            .value(draft.text)
            .onMount(returnsToHeading)
            .on('focus', () =>
              recipient && draft.form && formLocked(draft.form) && !draft.form.keepsTarget
                ? AppMessage.PickedRecipient({ conversation, participant: recipient.id })
                : undefined,
            )
            .on('input', ({ value }) =>
              AppMessage.EditedParticipantText({ conversation, text: value }),
            )
            .on(
              'keydown',
              ({ key, shift, composing }) =>
                key === 'Enter' && !shift && !composing ? submit() : undefined,
              { preventDefault: true },
            ),
          h.div.class('composer-actions').children(
            h.button
              .class(buttonClass({ iconOnly: true }), 'send')
              .attrs({
                type: 'submit',
                'aria-label': recipient ? `Send to ${recipient.title}` : 'Send to a participant',
                ...describedHint(hint),
              })
              .disabled(off || hint !== undefined || problem !== undefined)
              .children(icon(h, 'send')),
          ),
        ),
      ],
      context: undefined,
    }),
    h.div
      .id(line)
      .class('room-reach participant-reach')
      .children(recipientLine(h, scope, recipient, block)),
  )
}

export const participantPanel = (h: H, scope: ParticipantScope, state: AppModel): RoomPart => {
  const { conversation, participants, draft, view } = scope
  const recipient = recipientOf(participants, draft)

  const conversing =
    participants.length > 0 ||
    draft.text.trim() !== '' ||
    draft.outgoing !== null ||
    draft.accepted.length > 0

  return h.div
    .key(`participants-${conversation}`)
    .class('participants')
    .children(
      roster(h, scope, recipient, state),
      conversing
        ? participantLog(h, scope)
        : !view.collaboration &&
            h.p.class('room-message').children(collaborationOff, ' ', settingsLink(h)),
      conversing && participantComposer(h, scope, recipient),
    )
}

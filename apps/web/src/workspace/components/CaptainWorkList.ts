import { CaptainWork, CaptainWorkTarget } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Option, Record, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { ReturnFocus } from '#components/ReturnFocus'

import { GetCaptainWork } from '../../queries/GetCaptainWork.ts'
import { EndCaptainWork } from '../captain-commands.ts'
import { captainFailureText } from '../captain-failure.ts'
import { knownWork } from '../project-captain.ts'
import type { CaptainWorkResult } from '../project-captain.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'

const CaptainWorkMessage = UiSchema.TaggedEnum({
  RequestedEnd: { work: CaptainWork },
  EndedWork: { key: Schema.String },
  FailedEnd: { key: Schema.String, reason: WorkspaceError.fields.reason },
  PickedRecipient: { id: ThreadId },
})

export const CaptainWorkEvents = UiSchema.TaggedEnum({ OpenedThread: { id: ThreadId } })

type H = Html.H<typeof CaptainWorkMessage.Type>

const CaptainWorkModel = Schema.Struct({
  ending: Schema.Array(Schema.String),
  failures: Schema.Record(Schema.String, WorkspaceError.fields.reason),
})

type CaptainWorkModel = typeof CaptainWorkModel.Type

type WorkLook = {
  readonly key: string
  readonly title: string
  readonly detail: string
  readonly end?: { readonly action: EndAction; readonly target: CaptainWorkTarget }
  readonly recipient?: ThreadId
}

type EndAction = keyof typeof endingText

const endingText = { Stop: 'Stopping…', Cancel: 'Cancelling…', Discard: 'Discarding…' }

const runDetail = { Running: 'Running', Paused: 'Paused', Asking: 'Waiting for you' }

const requestDetail = {
  Open: 'Request open',
  Cancelling: 'Cancelling',
  Answered: 'Answer not delivered',
}

const watchDetail = { Open: 'Watching', Ended: 'Result not delivered' }

const endAction = { Open: 'Cancel', Answered: 'Discard', Ended: 'Discard' } as const

const targets = CaptainWorkTarget.cases

const workLook = CaptainWork.match({
  Run: ({ runId, state }): WorkLook => ({
    key: `run:${runId}`,
    title: 'Current run',
    detail: runDetail[state],
    end: { action: 'Stop', target: targets.Run.make({ runId }) },
  }),
  Input: ({ inputId, text }): WorkLook => ({
    key: `input:${inputId}`,
    title: text.trim() || 'Message with attachments',
    detail: 'Queued message',
    end: { action: 'Discard', target: targets.Input.make({ inputId }) },
  }),
  Request: ({ request, target, title, state }): WorkLook => ({
    key: `request:${request}`,
    title,
    detail: requestDetail[state],
    recipient: target,
    ...(state !== 'Cancelling' && {
      end: { action: endAction[state], target: targets.Request.make({ request, state }) },
    }),
  }),
  Watch: ({ id, name, state }): WorkLook => ({
    key: `watch:${id}`,
    title: name,
    detail: watchDetail[state],
    end: { action: endAction[state], target: targets.Watch.make({ id, state }) },
  }),
})

const endButton = (
  h: H,
  work: CaptainWork,
  { end, title }: WorkLook,
  ending: boolean,
  live: boolean,
) => {
  if (end === undefined) {
    return undefined
  }

  const { action } = end
  const label = ending ? endingText[action] : action

  return h.button
    .key(action)
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attrs({
      type: 'button',
      'aria-label': `${label} ${title}`,
      'aria-disabled': ending ? 'true' : undefined,
    })
    .disabled(!live)
    .onMount(ReturnFocus({ container: '.captain-work-row', target: '.captain-work-text' }))
    .on('click', CaptainWorkMessage.RequestedEnd({ work }))
    .children(label)
}

const workRow = (h: H, work: CaptainWork, model: CaptainWorkModel, live: boolean) => {
  const look = workLook(work)
  const { key, title, detail, end, recipient } = look
  const failure = model.failures[key]

  return h.li
    .key(key)
    .class('captain-work-row')
    .onMount(ReturnFocus({ container: '.captain-work', target: '.captain-work-title' }))
    .children(
      h.div
        .class('captain-work-text')
        .attr('tabindex', '-1')
        .children(
          recipient === undefined
            ? h.span.class('truncate').attr('title', title).children(title)
            : h.button
                .class('captain-link truncate')
                .attrs({ type: 'button', title })
                .on('click', CaptainWorkMessage.PickedRecipient({ id: recipient }))
                .children(title),
          h.span.class('captain-work-detail').children(detail),
          failure &&
            h.span
              .class('captain-work-error')
              .attr('role', 'alert')
              .children(
                captainFailureText(
                  failure,
                  `Could not ${(end?.action ?? 'Cancel').toLowerCase()} this. Try again.`,
                ),
              ),
        ),
      endButton(h, work, look, model.ending.includes(key), live),
    )
}

const statusText = (work: CaptainWorkResult) => {
  if (AsyncResult.isInitial(work)) {
    return 'Checking open work…'
  }

  return AsyncResult.isSuccess(work) && work.value.length === 0 ? 'No open work.' : ''
}

export const CaptainWorkListNoDeps = Html.component({
  name: 'CaptainWorkList',
  props: Schema.Struct({ ...GetCaptainWork.args.fields, live: Schema.Boolean }),
  model: CaptainWorkModel,
  message: CaptainWorkMessage,
  events: CaptainWorkEvents,
  queries: {
    work: {
      query: GetCaptainWork,
      restore: false,
      args: ({ props }: { readonly props: { readonly id: ThreadId } }) => ({ id: props.id }),
    },
  },
}).make({
  init: () => ({ ending: [], failures: {} }),
  update: {
    RequestedEnd: ($, { work }) => {
      const { key, end } = workLook(work)
      const { id, live } = $.props

      if (!live || end === undefined || $.model.ending.includes(key)) {
        return $.model
      }

      return $.evolve({
        ending: (ending) => [...ending, key],
        failures: (failures) => Record.remove(failures, key),
      }).run(
        EndCaptainWork.make({ id, work: end.target }).pipe(
          Command.match({
            onSuccess: () => CaptainWorkMessage.EndedWork({ key }),
            onFailure: ({ reason }) => CaptainWorkMessage.FailedEnd({ key, reason }),
          }),
        ),
      )
    },
    EndedWork: ($, { key }) =>
      $.evolve({ ending: (ending) => ending.filter((item) => item !== key) }),
    FailedEnd: ($, { key, reason }) =>
      $.evolve({
        ending: (ending) => ending.filter((item) => item !== key),
        failures: (failures) => ({ ...failures, [key]: reason }),
      }),
    PickedRecipient: ($, { id }) => $.emit(CaptainWorkEvents.OpenedThread({ id })),
  },
  view: (h, model) => {
    const { work } = h.queries
    const items = knownWork(work) ?? []

    const failure = AsyncResult.isFailure(work)
      ? Option.getOrUndefined(AsyncResult.error(work))
      : undefined

    return h.section
      .class('captain-work')
      .attr('aria-label', 'Open work')
      .children(
        h.p.class('captain-work-title').attr('tabindex', '-1').children('Open work'),
        h.p.class('captain-work-status').attr('role', 'status').children(statusText(work)),
        failure &&
          h.p
            .class('captain-work-error')
            .attr('role', 'alert')
            .children(captainFailureText(failure.reason, 'Could not check the open work.')),
        items.length > 0 &&
          h.ul
            .class('captain-work-items')
            .children(items.map((item) => workRow(h, item, model, h.props.live))),
      )
  },
})

export const CaptainWorkList = CaptainWorkListNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetCaptainWork.layer, EndCaptainWork.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)

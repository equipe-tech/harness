import { InputId } from '@harness/contracts/ids'
import { PausedMember, TeamLimit as Limit } from '@harness/contracts/team-limit'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { ReturnFocus } from '#components/ReturnFocus'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { quotaMoment } from '../../settings/quota-window.ts'
import { counted } from '../count-label.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { LimitedMembers, limitNotices, pausedGroups } from '../team-limit.ts'
import type { PausedGroup } from '../team-limit.ts'

const Action = Schema.Literals(['Continue', 'Schedule', 'Cancel'])

const changePause = (
  client: WorkspaceClient['Service'],
  { thread: id, runId, stopSequence, resetsAt, schedule }: PausedMember,
  action: typeof Action.Type,
) => {
  switch (action) {
    case 'Continue':
      return Effect.asVoid(
        client.SubmitThreadInput({
          id,
          inputId: InputId.make(`continue:${runId}:${stopSequence}`),
          text: '',
          continuation: true,
        }),
      )
    case 'Schedule':
      return schedule
        ? Effect.void
        : client.SetQuotaResume({
            id,
            runId,
            stopSequence,
            change: { _tag: 'Schedule', resetsAt },
          })
    case 'Cancel':
      return schedule
        ? client.SetQuotaResume({
            id,
            runId,
            stopSequence,
            change: { _tag: 'Cancel', token: schedule.token },
          })
        : Effect.void
  }
}

export class ChangePauses extends Command.Service<ChangePauses>()('workspace/ChangePauses', {
  args: { action: Action, members: Schema.Array(PausedMember) },
  success: Schema.Natural,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ action, members }) =>
          Effect.forEach(
            members,
            (member) =>
              changePause(client, member, action).pipe(
                Effect.match({ onFailure: () => 1, onSuccess: () => 0 }),
              ),
            { concurrency: 8 },
          ).pipe(Effect.map((failures) => failures.reduce((sum, failure) => sum + failure, 0))),
    ),
  )
}

const Props = Schema.Struct({
  limit: Limit,
  members: LimitedMembers,
  now: Schema.NullOr(Schema.Number),
  blocked: Schema.Boolean,
})

const Pending = Schema.Struct({ group: Schema.String, action: Action })

const Message = UiSchema.TaggedEnum({
  ChangedPauses: {},
  Clicked: { group: Schema.String, action: Action, members: Schema.Array(PausedMember) },
  Settled: { failed: Schema.Natural },
})

const pauseKey = ({ limit }: typeof Props.Type) =>
  JSON.stringify(
    limit.paused.map(({ thread, stopSequence, schedule }) => [
      thread,
      stopSequence,
      schedule?.token,
    ]),
  )

const scheduled = ({ members }: PausedGroup) => members.every(({ schedule }) => schedule)

const resumeLabel = (group: PausedGroup, now: number | null) => {
  const moment = quotaMoment(group.resetsAt, now ?? group.resetsAt)

  return scheduled(group) ? `Don’t resume ${moment}` : `Resume ${moment}`
}

export const TeamLimitNoDeps = Html.component({
  name: 'TeamLimit',
  props: Props,
  model: Schema.Struct({ pending: Schema.NullOr(Pending), failed: Schema.Natural }),
  message: Message,
  queries: { usage: { query: GetProviderUsage, args: () => ({}) } },
}).make({
  init: () => ({ pending: null, failed: 0 }),
  onPropsChange: (props, previous) =>
    pauseKey(props) === pauseKey(previous) ? undefined : Message.ChangedPauses(),
  update: {
    ChangedPauses: ($) => $.evolve({ pending: null, failed: 0 }),
    Clicked: ($, { group, action, members }) =>
      $.model.pending || $.props.blocked
        ? $.model
        : $.evolve({ pending: { group, action }, failed: 0 }).run(
            ChangePauses.make({ action, members }).pipe(
              Command.map((failed) => (failed > 0 ? Message.Settled({ failed }) : Component.noop)),
            ),
          ),
    Settled: ($, { failed }) => $.evolve({ pending: null, failed }),
  },
  view: (h, { pending, failed }) => {
    const { limit, members, now, blocked } = h.props
    const { usage: result } = h.queries
    const usage = AsyncResult.isSuccess(result) ? result.value : undefined
    const team = { limit, members, usage, now }
    const groups = pausedGroups(team)

    const action = (group: PausedGroup, name: typeof Action.Type, label: string) =>
      h.button
        .key(name === 'Continue' ? name : 'Resume')
        .class(buttonClass({ variant: 'secondary', size: 'xs' }), 'room-action')
        .attrs({
          type: 'button',
          'aria-busy': `${pending?.group === group.key && pending.action === name}`,
          'aria-disabled': `${pending !== null || blocked}`,
        })
        .on('click', () =>
          Message.Clicked({ group: group.key, action: name, members: group.members }),
        )
        .children(label)

    const resumes = (group: PausedGroup) =>
      (now === null || group.resetsAt > now) &&
      action(group, scheduled(group) ? 'Cancel' : 'Schedule', resumeLabel(group, now))

    return h.div
      .class('team-limit')
      .attrs({ role: 'group', 'aria-label': 'Plan limit' })
      .children(
        h.p
          .class('visually-hidden')
          .attr('role', 'status')
          .children(groups.map(({ text }) => text).join(' ')),
        limitNotices(team).map((notice) => h.p.key(notice).class('room-line').children(notice)),
        groups.map((group) =>
          h.div
            .key(group.key)
            .class('team-limit-pause')
            .attrs({ role: 'group', 'aria-label': group.text })
            .onMount(ReturnFocus({ container: '.room-header', target: 'h2' }))
            .children(
              h.p(group.text),
              h.div
                .class('team-limit-actions')
                .children(action(group, 'Continue', 'Continue'), resumes(group)),
            ),
        ),
        failed > 0 &&
          h.p
            .class('room-line')
            .attr('role', 'alert')
            .children(`Could not change ${counted(failed, 'agent')}. Try again.`),
      )
  },
})

export const TeamLimit = TeamLimitNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetProviderUsage.layer, ChangePauses.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)

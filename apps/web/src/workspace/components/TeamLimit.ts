import { InputId } from '@harness/contracts/ids'
import { PausedMember, TeamLimit as Limit } from '@harness/contracts/team-limit'
import { Effect, Layer, Option, Record, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { ReturnFocus } from '#components/ReturnFocus'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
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

const pauseKey = ({ thread, stopSequence, schedule }: PausedMember) =>
  JSON.stringify([thread, stopSequence, schedule?.token])

export class ChangePauses extends Command.Service<ChangePauses>()('workspace/ChangePauses', {
  args: { action: Action, members: Schema.Array(PausedMember) },
  success: Schema.Array(Schema.String),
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
                Effect.match({ onFailure: () => [pauseKey(member)], onSuccess: () => [] }),
              ),
            { concurrency: 8 },
          ).pipe(Effect.map((failed) => failed.flat())),
    ),
  )
}

const Props = Schema.Struct({
  limit: Limit,
  members: LimitedMembers,
  now: Schema.NullOr(Schema.Number),
  blocked: Schema.Boolean,
})

const Changes = Schema.Record(
  Schema.String,
  Schema.Struct({ action: Action, failed: Schema.Boolean }),
)

const Message = UiSchema.TaggedEnum({
  ChangedPauses: {},
  Clicked: { action: Action, members: Schema.Array(PausedMember) },
  Failed: { pauses: Schema.Array(Schema.String) },
})

const pauseKeys = ({ limit }: typeof Props.Type) => limit.paused.map(pauseKey)

const groupChanges = (changes: typeof Changes.Type, { members }: Pick<PausedGroup, 'members'>) =>
  members.flatMap((member) => changes[pauseKey(member)] ?? [])

const failureText = (changes: ReturnType<typeof groupChanges>) => {
  const failed = changes.filter((change) => change.failed)
  const agents = counted(failed.length, 'agent')

  if (!failed[0]) {
    return undefined
  }

  return failed[0].action === 'Continue'
    ? `Could not continue ${agents}. Try again.`
    : `Could not change the resume of ${agents}. Try again.`
}

export const TeamLimitNoDeps = Html.component({
  name: 'TeamLimit',
  props: Props,
  model: Schema.Struct({ changes: Changes }),
  message: Message,
  queries: { usage: { query: GetProviderUsage, args: () => ({}) } },
}).make({
  init: () => ({ changes: {} }),
  onPropsChange: (props, previous) =>
    pauseKeys(props).join() === pauseKeys(previous).join() ? undefined : Message.ChangedPauses(),
  update: {
    ChangedPauses: ($) => {
      const current = new Set(pauseKeys($.props))

      return $.evolve({ changes: Record.filter((_, key) => current.has(key)) })
    },
    Clicked: ($, { action, members }) => {
      const { changes } = $.model

      if ($.props.blocked || groupChanges(changes, { members }).some(({ failed }) => !failed)) {
        return $.model
      }

      const started = Record.fromIterableWith(members, (member) => [
        pauseKey(member),
        { action, failed: false },
      ])

      return $.evolve({ changes: { ...changes, ...started } }).run(
        ChangePauses.make({ action, members }).pipe(
          Command.map((pauses) =>
            pauses.length > 0 ? Message.Failed({ pauses }) : Component.noop,
          ),
        ),
      )
    },
    Failed: ($, { pauses }) =>
      $.evolve({
        changes: Record.map((change, key) =>
          pauses.includes(key) ? { ...change, failed: true } : change,
        ),
      }),
  },
  view: (h, { changes }) => {
    const { limit, members, now, blocked } = h.props
    const { usage: result } = h.queries
    const usage = Option.getOrUndefined(AsyncResult.value(result))
    const team = { limit, members, usage, now }
    const groups = pausedGroups(team)

    const action = (group: PausedGroup, name: typeof Action.Type, label: string) => {
      const pending = groupChanges(changes, group).filter(({ failed }) => !failed)

      return h.button
        .key(name === 'Continue' ? name : 'Resume')
        .class(buttonClass({ variant: 'secondary', size: 'xs' }), 'room-action')
        .attrs({
          type: 'button',
          'aria-busy': `${pending.some((change) => change.action === name)}`,
          'aria-disabled': `${pending.length > 0 || blocked}`,
        })
        .on('click', () => Message.Clicked({ action: name, members: group.members }))
        .children(label)
    }

    const resumes = (group: PausedGroup) =>
      group.action &&
      action(
        group,
        group.action,
        [group.action === 'Cancel' ? 'Don’t resume' : 'Resume', group.moment]
          .filter(Boolean)
          .join(' '),
      )

    const failure = (group: PausedGroup) => {
      const text = failureText(groupChanges(changes, group))

      return text && h.p.class('room-line').attr('role', 'alert').children(text)
    }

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
              failure(group),
            ),
        ),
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

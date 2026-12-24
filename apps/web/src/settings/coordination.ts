import {
  CoordinationSettings,
  GroupThreads,
  SetCoordination,
  ThreadGroup,
} from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { groupRequest, validGroupName } from '../workspace/sidebar-groups.ts'
import { SidebarSelection } from '../workspace/sidebar-selection.ts'
import { isArchived, isWorker } from '../workspace/thread-summary.ts'

export const CoordinationSectionProps = Schema.Struct({
  live: Schema.Boolean,
  project: Schema.String,
  threads: Schema.Array(ThreadSummary),
})

export const Panel = Schema.Literals(['Recipients', 'Groups'])

const Confirmation = Schema.NullOr(CoordinationSettings.fields.groups.value)

export const sameGroup = Schema.toEquivalence(Confirmation)

export const CoordinationSectionModel = Schema.Struct({
  panel: Panel,
  open: Schema.Boolean,
  group: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  original: Confirmation,
  selected: Schema.Array(ThreadId),
  memberships: SidebarSelection.fields.expectedMemberships,
  confirming: Confirmation,
  search: Schema.String,
  page: Schema.Natural,
  saving: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type CoordinationSectionModel = typeof CoordinationSectionModel.Type

export const CoordinationChange = Schema.Union([SetCoordination, GroupThreads])

const Edit = UiSchema.TaggedEnum({
  ChangedPolicy: { change: SetCoordination.fields.change },
  ChangedMember: {
    thread: ThreadId,
    group: ThreadGroup.fields.id,
    expectedGroup: Schema.NullOr(ThreadGroup.fields.id),
  },
  SubmittedName: {},
  ConfirmedUngroup: { group: Schema.String },
})

export const CoordinationSectionMessage = UiSchema.TaggedEnum({
  PickedPanel: { panel: Panel },
  ChangedMenu: { open: Schema.Boolean },
  PickedGroup: { group: Schema.NullOr(Schema.String) },
  EditedName: { name: Schema.String },
  ToggledSelection: { thread: ThreadId },
  ChangedConfirmation: { confirming: Confirmation },
  EditedSearch: { search: Schema.String },
  PickedPage: { page: Schema.Natural },
  RequestedChange: { edit: Edit },
  SavedChange: { project: Schema.String, group: Schema.optionalKey(Schema.NullOr(Schema.String)) },
  FailedChange: {
    project: Schema.String,
    reason: WorkspaceError.fields.reason,
    review: Schema.optionalKey(Schema.Literal(true)),
  },
  ClickedRefresh: {},
})

export const unobservedGroup = { original: null, memberships: [] }

export const emptyGroup = {
  ...unobservedGroup,
  group: null,
  name: null,
  selected: [],
  confirming: null,
  open: false,
}

export const eligibleThreads = (
  { project, threads }: typeof CoordinationSectionProps.Type,
  retained: ReadonlyArray<ThreadId> = [],
) => {
  const recipients = new Set(retained)

  return threads.filter(
    (thread) =>
      thread.project === project &&
      !isWorker(thread) &&
      !thread.starting &&
      (!isArchived(thread) || recipients.has(thread.id)),
  )
}

type ObservedFields = Pick<
  CoordinationSectionModel,
  'group' | 'original' | 'selected' | 'memberships'
>

export const observedGroup = (
  { group, original, selected, memberships }: ObservedFields,
  { groups }: CoordinationSettings,
) => ({
  original: original ?? groups.find(({ id }) => id === group) ?? null,
  memberships: selected.map(
    (thread) =>
      memberships.find((entry) => entry.thread === thread) ?? {
        thread,
        group: groups.find(({ threads }) => threads.includes(thread))?.id ?? null,
      },
  ),
})

const renameRequest = (
  { project, groups }: CoordinationSettings,
  group: string,
  original: typeof Confirmation.Type,
  name: string,
) => {
  const current = groups.find(({ id }) => id === group)

  return current && original && name !== current.name
    ? groupRequest({ mode: 'Edit', project, original, name, icon: original.icon ?? null })
    : undefined
}

export const groupEdit = (
  model: CoordinationSectionModel,
  settings: CoordinationSettings,
  threads: ReadonlyArray<ThreadSummary>,
): typeof GroupThreads.Type | undefined => {
  const name = model.name?.trim()

  if (!validGroupName(name) || model.confirming) {
    return undefined
  }

  const { original, memberships } = observedGroup(model, settings)

  if (model.group !== null) {
    return renameRequest(settings, model.group, original, name)
  }

  const active = new Set(threads.map(({ id }) => id))

  const [anchor] = model.selected

  return anchor !== undefined && model.selected.every((id) => active.has(id))
    ? groupRequest({
        mode: 'Create',
        selection: { project: settings.project, anchor, expectedMemberships: memberships },
        name,
        icon: null,
      })
    : undefined
}

export const grantLocked = (enabled: boolean, granted: boolean) => !enabled && !granted

const validPolicyChange = (
  change: (typeof SetCoordination.Type)['change'],
  settings: CoordinationSettings,
  props: typeof CoordinationSectionProps.Type,
) => {
  switch (change._tag) {
    case 'Grant':
      return (
        (change.field === 'enabled' || !grantLocked(settings.enabled, settings[change.field])) &&
        settings[change.field] !== change.checked
      )
    case 'Recipient': {
      const granted = settings.recipients.includes(change.thread)

      return (
        !grantLocked(settings.enabled, granted) &&
        granted !== change.checked &&
        eligibleThreads(props, settings.recipients).some(({ id }) => id === change.thread)
      )
    }
    case 'RevokeStart':
      return settings.starts.some(
        ({ source, target }) => source === change.source && target === change.target,
      )
  }
}

export const projectedPolicy = (
  settings: CoordinationSettings,
  change: (typeof SetCoordination.Type)['change'],
): CoordinationSettings => {
  switch (change._tag) {
    case 'Grant':
      return { ...settings, [change.field]: change.checked }
    case 'Recipient':
      return {
        ...settings,
        recipients: change.checked
          ? [...settings.recipients, change.thread]
          : settings.recipients.filter((id) => id !== change.thread),
      }
    case 'RevokeStart':
      return settings
  }
}

const membershipChange = (
  { thread, group, expectedGroup }: Extract<typeof Edit.Type, { _tag: 'ChangedMember' }>,
  { project, groups }: CoordinationSettings,
  active: ReadonlySet<ThreadId>,
  confirming: boolean,
): typeof GroupThreads.Type | 'InvalidSettings' | undefined => {
  if (confirming || !active.has(thread)) {
    return undefined
  }

  const membership = groups.find(({ threads }) => threads.includes(thread))

  if ((membership?.id ?? null) !== expectedGroup) {
    return 'InvalidSettings'
  }

  return expectedGroup === group
    ? { project, action: 'remove', group, threads: [thread] }
    : { project, action: 'add', group, threads: [thread], expectedGroup }
}

export const coordinationChange = (
  edit: typeof Edit.Type,
  model: CoordinationSectionModel,
  settings: CoordinationSettings,
  props: typeof CoordinationSectionProps.Type,
): typeof CoordinationChange.Type | 'InvalidSettings' | undefined => {
  if (edit._tag === 'ChangedPolicy') {
    return validPolicyChange(edit.change, settings, props)
      ? { project: settings.project, change: edit.change }
      : undefined
  }

  const threads = eligibleThreads(props)

  if (edit._tag === 'SubmittedName') {
    return groupEdit(model, settings, threads)
  }

  const active = new Set(threads.map(({ id }) => id))
  const { project } = settings
  const current = settings.groups.find(({ id }) => id === model.group)

  if (!current || current.id !== edit.group) {
    return undefined
  }

  if (edit._tag === 'ConfirmedUngroup') {
    return sameGroup(model.confirming, current)
      ? groupRequest({ mode: 'Ungroup', project, original: current, threads: current.threads })
      : undefined
  }

  return membershipChange(edit, settings, active, model.confirming !== null)
}

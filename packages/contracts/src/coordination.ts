import { Schema } from 'effect'

import { RoomId, ThreadId } from './ids.ts'
import { ThreadTitle } from './thread-organization.ts'

export const ThreadGroupIcon = Schema.Literals([
  'folder',
  'fileCode',
  'bolt',
  'alert',
  'branch',
  'package',
])

export type ThreadGroupIcon = typeof ThreadGroupIcon.Type

const LookName = Schema.String.check(Schema.isPattern(/^[a-zA-Z]{1,40}$/u))

export const GroupLook = Schema.Struct({
  glyph: LookName,
  color: Schema.optionalKey(LookName),
})

export type GroupLook = typeof GroupLook.Type

export const ThreadGroup = Schema.Struct({
  id: Schema.NonEmptyString,
  name: ThreadTitle,
  icon: Schema.optionalKey(ThreadGroupIcon),
  look: Schema.optionalKey(GroupLook),
})

export const groupLook = ({
  icon,
  look,
}: Pick<typeof ThreadGroup.Type, 'icon' | 'look'>): GroupLook | null =>
  look ?? (icon ? { glyph: icon } : null)

export const ProjectGroups = Schema.Struct({
  project: Schema.NonEmptyString,
  groups: Schema.Array(Schema.Struct({ ...ThreadGroup.fields, threads: Schema.Array(ThreadId) })),
})

export type ProjectGroups = typeof ProjectGroups.Type

export const RoomLog = Schema.Struct({
  group: ThreadGroup.fields.id,
  room: RoomId,
  sequence: Schema.Natural,
})

export type RoomLog = typeof RoomLog.Type

export const ConfirmedTeam = Schema.Struct({
  room: RoomId,
  readers: Schema.Array(ThreadId),
  losesReports: Schema.optionalKey(Schema.Natural),
})

export type ConfirmedTeam = typeof ConfirmedTeam.Type

export const GroupThreads = Schema.Struct({
  project: Schema.NonEmptyString,
  deletesRooms: Schema.optionalKey(Schema.NonEmptyArray(RoomLog)),
  confirmsTeam: Schema.optionalKey(ConfirmedTeam),
  action: Schema.Literals(['create', 'add', 'remove', 'rename', 'ungroup']),
  threads: Schema.optionalKey(
    Schema.Array(ThreadId).annotate({
      description: 'For ungroup, provide the complete set of confirmed group members.',
    }),
  ),
  group: Schema.optionalKey(ThreadGroup.fields.id),
  expectedGroup: Schema.optionalKey(
    Schema.NullOr(ThreadGroup.fields.id).annotate({
      description:
        'For add without expectedMemberships, provide the shared source group ID or null.',
    }),
  ),
  expectedMemberships: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ thread: ThreadId, group: Schema.NullOr(ThreadGroup.fields.id) }),
    ).annotate({
      description:
        'For create, add or remove, give each selected thread once with its observed group ID or null.',
    }),
  ),
  name: Schema.optionalKey(Schema.String),
  expectedIcon: Schema.optionalKey(Schema.NullOr(ThreadGroupIcon)),
  expectedName: Schema.optionalKey(
    Schema.String.annotate({ description: 'The observed group name before editing.' }),
  ),
  icon: Schema.optionalKey(
    Schema.NullOr(ThreadGroupIcon).annotate({
      description: 'For create or rename. Omit to keep the existing icon or use null to clear it.',
    }),
  ),
  expectedLook: Schema.optionalKey(Schema.NullOr(GroupLook)),
  look: Schema.optionalKey(
    Schema.NullOr(GroupLook).annotate({
      description:
        'For create or rename. Replaces icon. Omit to keep the existing look or use null to clear it.',
    }),
  ),
})

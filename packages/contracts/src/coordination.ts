import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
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

export const ThreadGroup = Schema.Struct({
  id: Schema.NonEmptyString,
  name: ThreadTitle,
  icon: Schema.optionalKey(ThreadGroupIcon),
})

const StartContact = Schema.Struct({ source: ThreadId, target: ThreadId })

export const SetCoordination = Schema.Struct({
  project: Schema.NonEmptyString,
  change: Schema.TaggedUnion({
    Grant: { field: Schema.Literals(['enabled', 'results', 'manage']), checked: Schema.Boolean },
    Recipient: { thread: ThreadId, checked: Schema.Boolean },
    RevokeStart: StartContact.fields,
  }),
})

export const CoordinationSettings = Schema.Struct({
  project: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  results: Schema.Boolean,
  manage: Schema.Boolean,
  recipients: Schema.Array(ThreadId),
  starts: Schema.Array(StartContact),
  groups: Schema.Array(Schema.Struct({ ...ThreadGroup.fields, threads: Schema.Array(ThreadId) })),
})

export type CoordinationSettings = typeof CoordinationSettings.Type

export const GroupThreads = Schema.Struct({
  project: Schema.NonEmptyString,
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
})

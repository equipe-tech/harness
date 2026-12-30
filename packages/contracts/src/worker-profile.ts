import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { LaneTitle } from './lane-title.ts'
import { ThreadSettings } from './thread-settings.ts'
import { WorkerRole } from './worker-role.ts'

export const WorkerProfile = Schema.Struct({
  id: ThreadId,
  name: WorkerRole.fields.name,
  settings: Schema.optionalKey(ThreadSettings),
  lane: Schema.optionalKey(LaneTitle),
})

export type WorkerProfile = typeof WorkerProfile.Type

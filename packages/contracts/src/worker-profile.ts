import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { ThreadSettings } from './thread-settings.ts'
import { WorkerRole } from './worker-role.ts'

export const WorkerProfile = Schema.Struct({
  id: ThreadId,
  name: WorkerRole.fields.name,
  settings: Schema.optionalKey(ThreadSettings),
})

export type WorkerProfile = typeof WorkerProfile.Type

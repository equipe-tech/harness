import { Schema } from 'effect'

import { InputId } from './ids.ts'

export const QueuePlace = Schema.Struct({
  item: InputId,
  version: InputId,
  position: Schema.Finite,
})

export type QueuePlace = typeof QueuePlace.Type

import { Schema } from 'effect'

export const readingSpeeds = [0.75, 1, 1.25, 1.5] as const

export const ReadingSpeed = Schema.Literals(readingSpeeds)

export const ReadAloudPreferences = Schema.Struct({
  voice: Schema.String,
  speed: ReadingSpeed,
  skipsCode: Schema.Boolean,
})

export type ReadAloudPreferences = typeof ReadAloudPreferences.Type

export const defaultReadAloud: ReadAloudPreferences = { voice: '', speed: 1, skipsCode: true }

export const speedLabel = (speed: number) => `${speed}×`

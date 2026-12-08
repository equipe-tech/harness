import { Effect, Schedule } from 'effect'

export const pollUntil = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: done }))

import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'

import { paintVariables } from './StyleVariables.ts'

export const styleLength = <const Name extends string>(name: Name, property: string) =>
  Mount.make(
    name,
    {
      args: { width: Schema.Number },
      paint: (node: HTMLElement, { width }) => paintVariables(node, { [property]: `${width}px` }),
    },
    (node: HTMLElement, _initial, changes) =>
      Stream.runForEach(changes, ({ width }) =>
        Effect.sync(() => paintVariables(node, { [property]: `${width}px` })),
      ).pipe(Effect.as(Component.noop)),
  )

import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'

export const Variables = Schema.Record(Schema.String, Schema.String)

export const paintVariables = (node: HTMLElement, variables: typeof Variables.Type) => {
  if ('style' in node) {
    for (const [name, value] of Object.entries(variables)) {
      node.style.setProperty(name, value)
    }
  }
}

export const styleVariables = <const Name extends string>(name: Name) =>
  Mount.make(
    name,
    {
      args: { variables: Variables },
      paint: (node: HTMLElement, { variables }) => paintVariables(node, variables),
    },
    (node: HTMLElement, _initial, changes) =>
      Stream.runForEach(changes, ({ variables }) =>
        Effect.sync(() => paintVariables(node, variables)),
      ).pipe(Effect.as(Component.noop)),
  )

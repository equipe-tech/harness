import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'

const paint = (node: HTMLElement, property: string, width: number) => {
  if ('style' in node) {
    node.style.setProperty(property, `${width}px`)
  }
}

export const styleLength = <const Name extends string>(name: Name, property: string) =>
  Mount.make(
    name,
    {
      args: { width: Schema.Number },
      paint: (node: HTMLElement, { width }) => paint(node, property, width),
    },
    (node: HTMLElement, _initial, changes) =>
      Stream.runForEach(changes, ({ width }) =>
        Effect.sync(() => paint(node, property, width)),
      ).pipe(Effect.as(Component.noop)),
  )

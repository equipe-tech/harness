import { Effect, Queue, Stream } from 'effect'

export const measuredOnResize = <A>(nodes: ReadonlyArray<Element>, read: () => A) =>
  Stream.callback<A>((queue) => {
    const report = () => Queue.offerUnsafe(queue, read())

    return Effect.gen(function* () {
      report()

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(report)

        nodes.forEach((node) => observer.observe(node))

        yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
      }
    })
  }).pipe(Stream.changes)

type StackLink = {
  readonly number: number
  readonly headRefName: string
  readonly baseRefName: string
}

type StackChain<Layer> = {
  readonly layers: ReadonlyArray<Layer>
  readonly position: number
}

type NativeEntry = { readonly position: number; readonly number: number }

const layersPerDirection = 25

export const nativeChain = <Layer>(
  current: number,
  stack: { readonly size: number; readonly entries: ReadonlyArray<NativeEntry> },
  layerFor: (number: number) => Layer | undefined,
): StackChain<Layer> | null => {
  const entries = stack.entries.toSorted((left, right) => left.position - right.position)
  const numbers = entries.map(({ number }) => number)
  const position = numbers.indexOf(current) + 1

  const consistent =
    position > 0 &&
    entries.length === stack.size &&
    new Set(numbers).size === numbers.length &&
    entries.every((entry, index) => entry.position === index + 1)

  const layers = numbers.flatMap((number) => {
    const layer = layerFor(number)

    return layer === undefined ? [] : [layer]
  })

  return consistent && layers.length === numbers.length ? { layers, position } : null
}

export const inferredChain = <Layer extends StackLink>(
  current: Layer,
  openPullRequests: {
    readonly withHead: (branch: string) => ReadonlyArray<Layer> | undefined
    readonly withBase: (branch: string) => ReadonlyArray<Layer> | undefined
  },
  defaultBranch: string,
) => {
  const seen = new Set([current.number])
  const missingHeads: Array<string> = []
  const missingBases: Array<string> = []

  const walk = (
    branchOf: (layer: Layer) => string,
    neighbors: (branch: string) => ReadonlyArray<Layer> | undefined,
    missing: Array<string>,
  ) => {
    const found: Array<Layer> = []
    let branch = branchOf(current)

    while (found.length < layersPerDirection && branch !== defaultBranch) {
      const candidates = neighbors(branch)

      if (candidates === undefined) {
        missing.push(branch)

        break
      }

      const [next, ...others] = candidates

      if (next === undefined || others.length > 0 || seen.has(next.number)) {
        break
      }

      seen.add(next.number)

      found.push(next)

      branch = branchOf(next)
    }

    return found
  }

  const below = walk((layer) => layer.baseRefName, openPullRequests.withHead, missingHeads)
  const above = walk((layer) => layer.headRefName, openPullRequests.withBase, missingBases)

  const chain: StackChain<Layer> | null =
    below.length + above.length === 0
      ? null
      : { layers: [...below.toReversed(), current, ...above], position: below.length + 1 }

  return { chain, missingHeads, missingBases }
}

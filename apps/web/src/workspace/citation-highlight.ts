const registryOf = ({ defaultView }: Document) =>
  typeof Highlight === 'undefined' ? undefined : defaultView?.CSS?.highlights

export const paintHighlight = (document: Document, name: string, range: Range) => {
  const registry = registryOf(document)

  if (registry === undefined) {
    return undefined
  }

  const highlight = new Highlight(range)

  registry.set(name, highlight)

  return () => {
    if (registry.get(name) === highlight) {
      registry.delete(name)
    }
  }
}

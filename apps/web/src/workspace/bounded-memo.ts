export const boundedMemo = <A>(budget: number, compute: (key: string) => A) => {
  const entries = new Map<string, A>()
  let size = 0

  return (key: string): A => {
    const cached = entries.get(key)

    if (cached !== undefined) {
      entries.delete(key)

      entries.set(key, cached)

      return cached
    }

    const value = compute(key)

    if (key.length > budget) {
      return value
    }

    entries.set(key, value)

    size += key.length

    for (const oldest of entries.keys()) {
      if (size <= budget) {
        break
      }

      entries.delete(oldest)

      size -= oldest.length
    }

    return value
  }
}

export const boundedMemo = <A>(limit: number, compute: (key: string) => A) => {
  const entries = new Map<string, A>()

  return (key: string): A => {
    const cached = entries.get(key)

    if (cached !== undefined) {
      entries.delete(key)

      entries.set(key, cached)

      return cached
    }

    const value = compute(key)

    entries.set(key, value)

    for (const oldest of entries.keys()) {
      if (entries.size <= limit) {
        break
      }

      entries.delete(oldest)
    }

    return value
  }
}

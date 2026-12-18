export const copyOnWrite = <K, V>(source: ReadonlyMap<K, V>) => {
  let owned: Map<K, V> | undefined

  return {
    read: (): ReadonlyMap<K, V> => owned ?? source,
    write: (): Map<K, V> => (owned ??= new Map(source)),
  }
}

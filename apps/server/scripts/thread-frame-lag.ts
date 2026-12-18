export const makeThreadFrameLag = (tabs: number) => {
  const readers = Array.from({ length: tabs }, () => ({
    through: 0,
    pending: new Map<number, number>(),
  }))

  const samples: Array<number> = []

  const commit = (sequence: number, at: number) => {
    for (const reader of readers) {
      if (sequence > reader.through) {
        reader.pending.set(sequence, at)
      } else {
        samples.push(0)
      }
    }
  }

  const detail = (index: number, sequence: number, at: number) => {
    const reader = readers[index]

    if (reader === undefined || sequence <= reader.through) {
      return
    }

    reader.through = sequence

    for (const [end, committed] of reader.pending) {
      if (end > sequence) {
        break
      }

      samples.push(at - committed)

      reader.pending.delete(end)
    }
  }

  return {
    commit,
    detail,
    samples,
    caughtUp: () => readers.every(({ pending }) => pending.size === 0),
  }
}

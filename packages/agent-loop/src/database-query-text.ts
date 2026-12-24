const slots = 16

export const makeQueryText = () => {
  const names = new Array<string>(slots)
  const ids = new Array<number>(slots)

  const remember = (id: number, text: string) => {
    if (text.length >= 128 && text.length <= 8192) {
      const index = id % slots

      names[index] = text

      ids[index] = id
    }

    return text
  }

  const encode = (id: number, text: string) => {
    const known = ids[names.indexOf(text)]

    return known ?? remember(id, text)
  }

  const decode = (id: number, value: string | number) => {
    if (typeof value === 'string') {
      return remember(id, value)
    }

    const index = value % slots
    const text = names[index]

    if (ids[index] !== value || text === undefined) {
      throw new Error('Unrecognized reader statement.')
    }

    return text
  }

  return { encode, decode }
}

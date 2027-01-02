const encoder = new TextEncoder()

const requestLimit = 62 * 1024

const reservedText = 10_000

export const excerptByteLimit = 48 * 1024

export const encodedSize = (value: unknown) => encoder.encode(JSON.stringify(value)).length

export const fitsRequest = (text: string, targets: ReadonlyArray<unknown>) =>
  Math.max(encodedSize(text), reservedText) + encodedSize(targets) <= requestLimit

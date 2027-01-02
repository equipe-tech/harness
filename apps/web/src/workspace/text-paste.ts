const attachmentThreshold = 32 * 1024

const encoder = new TextEncoder()

const isVKey = ({ key, code }: Pick<KeyboardEvent, 'key' | 'code'>) =>
  /^[a-z]$/iu.test(key) ? key.toLowerCase() === 'v' : code === 'KeyV'

export const isPasteAsTextShortcut = (
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac: boolean,
) =>
  isVKey(event) &&
  event.shiftKey &&
  !event.altKey &&
  (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)

export const becomesAttachment = ({
  text,
  asText,
  exceedsLimit,
}: {
  readonly text: string
  readonly asText: boolean
  readonly exceedsLimit: boolean
}) =>
  !asText &&
  text !== '' &&
  (exceedsLimit ||
    text.length >= attachmentThreshold ||
    encoder.encode(text).byteLength >= attachmentThreshold)

export const nextPastedTextName = (existing: ReadonlyArray<string>) => {
  const names = new Set(existing.map((name) => name.toLowerCase()))
  let name = 'pasted-text.txt'

  for (let sequence = 2; names.has(name); sequence += 1) {
    name = `pasted-text-${sequence}.txt`
  }

  return name
}

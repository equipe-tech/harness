type PressedKey = Pick<KeyboardEvent, 'key'> &
  Partial<Pick<KeyboardEvent, 'code' | 'getModifierState'>>

const physicalLetter = ({ key, code }: PressedKey) =>
  /^[\p{L}\p{M}]+$/u.test(key) && !/\p{Script=Latin}/u.test(key)
    ? code?.match(/^Key([A-Z])$/u)?.[1]?.toLowerCase()
    : undefined

export const shortcutLetter = (event: PressedKey) =>
  event.getModifierState?.('AltGraph') && !/^[a-z0-9]$/iu.test(event.key)
    ? undefined
    : (physicalLetter(event) ?? event.key.toLowerCase())

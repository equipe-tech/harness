type Press = Pick<KeyboardEvent, 'code' | 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>

type TerminalAction = 'Find' | 'PreviousCommand' | 'NextCommand'

const actions = new Map<string, TerminalAction>([
  ['f', 'Find'],
  ['arrowup', 'PreviousCommand'],
  ['arrowdown', 'NextCommand'],
])

export const isTerminalShortcut = ({
  code,
  ctrlKey,
  altKey,
  metaKey,
}: Pick<Press, 'code' | 'ctrlKey' | 'altKey' | 'metaKey'>) =>
  code === 'Backquote' && ctrlKey && !altKey && !metaKey

export const terminalAction = (
  { key, ctrlKey, altKey, metaKey, shiftKey }: Omit<Press, 'code'>,
  apple: boolean,
) => {
  const held = apple
    ? metaKey && !ctrlKey && !shiftKey && !altKey
    : ctrlKey && shiftKey && !metaKey && !altKey

  return held ? actions.get(key.toLowerCase()) : undefined
}

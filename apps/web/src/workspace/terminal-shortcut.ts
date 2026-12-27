export const isTerminalShortcut = ({ code, ctrlKey, altKey, metaKey }: KeyboardEvent) =>
  code === 'Backquote' && ctrlKey && !altKey && !metaKey

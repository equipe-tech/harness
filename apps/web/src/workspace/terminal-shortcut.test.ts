import { expect, test } from 'bun:test'

import { terminalAction } from './terminal-shortcut.ts'

const press = { key: 'f', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false }

test('takes Cmd on Apple devices and Ctrl+Shift elsewhere, and leaves Ctrl+F to the shell', () => {
  expect(terminalAction({ ...press, metaKey: true }, true)).toBe('Find')

  expect(terminalAction({ ...press, metaKey: true, key: 'ArrowUp' }, true)).toBe('PreviousCommand')

  expect(terminalAction({ ...press, ctrlKey: true }, true)).toBeUndefined()

  expect(terminalAction({ ...press, ctrlKey: true, shiftKey: true, key: 'F' }, false)).toBe('Find')

  expect(terminalAction({ ...press, ctrlKey: true }, false)).toBeUndefined()
})

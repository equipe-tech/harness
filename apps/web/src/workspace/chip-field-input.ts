export const deletions = new Map<string, -1 | 1>([
  ['deleteContentBackward', -1],
  ['deleteContentForward', 1],
  ['deleteWordBackward', -1],
  ['deleteWordForward', 1],
  ['deleteSoftLineBackward', -1],
  ['deleteSoftLineForward', 1],
  ['deleteHardLineBackward', -1],
  ['deleteHardLineForward', 1],
  ['deleteEntireSoftLine', -1],
  ['deleteContent', -1],
])

export const characterDeletions = new Set(['deleteContentBackward', 'deleteContentForward'])

export const lineBreaks = new Set(['insertLineBreak', 'insertParagraph'])

export const isModified = (event: KeyboardEvent) => event.metaKey || event.ctrlKey

export const arrows = new Map<string, -1 | 1>([
  ['ArrowLeft', -1],
  ['ArrowRight', 1],
])

export const row = (index: number) =>
  `document.querySelector('[data-inbox-thread="entry-${index}"]')`

export const complete = (index: number) =>
  `document.querySelector('[aria-label="Complete Task ${index}"]')`

const markSpacing = 5

export const markCount = (turns: number, height: number) =>
  Math.min(turns, Math.max(2, Math.floor(height / markSpacing)))

export const markOfTurn = (index: number, turns: number, marks: number) =>
  Math.floor((index * marks) / turns)

export const turnAtOffset = (offset: number, turns: number) =>
  Math.max(0, Math.min(turns - 1, Math.floor(offset * turns)))

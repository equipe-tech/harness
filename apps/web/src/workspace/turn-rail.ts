const markSpacing = 5

export const markCount = (turns: number, height: number) =>
  Math.min(turns, Math.max(2, Math.floor(height / markSpacing)))

export const markOfTurn = (index: number, turns: number, marks: number) =>
  Math.floor((index * marks) / turns)

export const turnAtOffset = (offset: number, turns: number, marks: number) => {
  const position = Math.max(0, offset * marks)
  const mark = Math.min(marks - 1, Math.floor(position))
  const first = Math.ceil((mark * turns) / marks)
  const next = Math.ceil(((mark + 1) * turns) / marks)

  return Math.min(next - 1, first + Math.floor((position - mark) * (next - first)))
}

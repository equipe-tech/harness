export const savedOrder = (saved: ReadonlyArray<string> | null, shown: ReadonlyArray<string>) =>
  saved === null ? shown : [...saved, ...shown.filter((id) => !saved.includes(id))]

export const movedItems = (
  saved: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  from: number,
  to: number,
) => {
  const moved = [...shown]

  moved.splice(to, 0, ...moved.splice(from, 1))

  const order = moved.values()

  return savedOrder(saved, shown).map((id) =>
    shown.includes(id) ? (order.next().value ?? id) : id,
  )
}

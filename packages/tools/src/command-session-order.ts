const maxSessions = 64
const protectedSessions = 8

export const sessionToPrune = <S extends { readonly state: { readonly _tag: string } }>(
  sessionsInOrder: ReadonlyMap<number, S>,
  include: (session: S) => boolean = () => true,
): S | undefined => {
  if (sessionsInOrder.size <= maxSessions) {
    return undefined
  }

  const candidates = Array.from(sessionsInOrder.values()).filter(include)

  if (candidates.length <= maxSessions) {
    return undefined
  }

  const eligible = candidates.slice(0, -protectedSessions - 1)

  return eligible.find(({ state }) => state._tag === 'Exited') ?? eligible[0]
}

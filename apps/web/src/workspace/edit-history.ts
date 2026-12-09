export type EditKind = 'Other' | { readonly typedAt: number }

export type EditHistory<S> = {
  readonly undo: ReadonlyArray<S>
  readonly redo: ReadonlyArray<S>
  readonly typedAt: number | null
}

const typingPause = 800

const depth = 200

export const emptyHistory: EditHistory<never> = { undo: [], redo: [], typedAt: null }

export const recorded = <S>(history: EditHistory<S>, before: S, kind: EditKind): EditHistory<S> => {
  const typedAt = kind === 'Other' ? null : kind.typedAt

  if (typedAt !== null && history.typedAt !== null && typedAt - history.typedAt < typingPause) {
    return { ...history, typedAt }
  }

  return { undo: [...history.undo, before].slice(-depth), redo: [], typedAt }
}

type Step<S> = { readonly history: EditHistory<S>; readonly state: S }

export const undone = <S>(history: EditHistory<S>, current: S): Step<S> | undefined => {
  const state = history.undo.at(-1)

  return state === undefined
    ? undefined
    : {
        history: {
          undo: history.undo.slice(0, -1),
          redo: [...history.redo, current],
          typedAt: null,
        },
        state,
      }
}

export const redone = <S>(history: EditHistory<S>, current: S): Step<S> | undefined => {
  const state = history.redo.at(-1)

  return state === undefined
    ? undefined
    : {
        history: {
          undo: [...history.undo, current],
          redo: history.redo.slice(0, -1),
          typedAt: null,
        },
        state,
      }
}

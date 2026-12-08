export type EditKind = 'Typing' | 'Other'

export type EditHistory<S> = {
  readonly undo: ReadonlyArray<S>
  readonly redo: ReadonlyArray<S>
  readonly typedAt: number | null
}

const typingPause = 800

const depth = 200

export const emptyHistory: EditHistory<never> = { undo: [], redo: [], typedAt: null }

export const recorded = <S>(
  history: EditHistory<S>,
  before: S,
  kind: EditKind,
  at: number,
): EditHistory<S> => {
  if (kind === 'Typing' && history.typedAt !== null && at - history.typedAt < typingPause) {
    return { ...history, typedAt: at }
  }

  return {
    undo: [...history.undo, before].slice(-depth),
    redo: [],
    typedAt: kind === 'Typing' ? at : null,
  }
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

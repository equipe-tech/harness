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

export const scopedHistory = <S>(scope: () => string | undefined) => {
  let history: EditHistory<S> = emptyHistory
  let current = scope()

  const left = () => {
    const next = scope()
    const changed = next !== current

    if (changed) {
      current = next

      history = emptyHistory
    }

    return changed
  }

  return {
    left,
    clear: () => {
      history = emptyHistory
    },
    record: (before: S, kind: EditKind) => {
      left()

      history = recorded(history, before, kind)
    },
    travel: (step: typeof undone<S>, from: S) => {
      left()

      const moved = step(history, from)

      history = moved?.history ?? history

      return moved?.state
    },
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

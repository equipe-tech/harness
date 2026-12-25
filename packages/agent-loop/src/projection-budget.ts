import type { WorkspaceSnapshotData } from './database-protocol.ts'

const rowOverheadBytes = 256

export const workspaceBudgetBytes = 8 * 1024 * 1024

export const projectionBytes = (rows: ReadonlyArray<object>, limit = Infinity) => {
  let bytes = rowOverheadBytes * rows.length

  for (const row of rows) {
    if (bytes > limit) {
      break
    }

    for (const value of Object.values(row)) {
      if (typeof value === 'string') {
        bytes += 2 * value.length
      } else if (ArrayBuffer.isView(value)) {
        bytes += value.byteLength
      }
    }
  }

  return bytes
}

export const workspaceBytes = ({ rows, starts }: WorkspaceSnapshotData) =>
  projectionBytes(rows, workspaceBudgetBytes) + projectionBytes(starts, workspaceBudgetBytes)

const thresholds = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
]

const waveLength = 14
const cycleTime = 1800

export const mosaicOpacity = (column: number, row: number, time: number) => {
  const threshold = ((thresholds[row % 4]?.[column % 4] ?? 0) + 0.5) / 16
  const position = (column + row * 0.6) / waveLength - time / cycleTime
  const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * position)

  return wave > threshold ? 0.16 + 0.34 * wave : 0.05
}

export const mosaicGrid = (width: number, height: number, cell: number) => ({
  columns: Math.max(1, Math.ceil(width / cell)),
  rows: Math.max(1, Math.ceil(height / cell)),
})

const revealCells = [16, 8, 4, 2]
const revealTime = 480

export const revealCell = (elapsed: number) =>
  revealCells[Math.floor((Math.max(0, elapsed) / revealTime) * revealCells.length)]

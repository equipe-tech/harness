import { expect, test } from 'bun:test'

import { threadStatusCells } from './ThreadStatus.ts'

const rows = (status: Parameters<typeof threadStatusCells>[0]) => {
  const cells = threadStatusCells(status).map((lit) => (lit ? '#' : '.'))

  return [0, 4, 8, 12].map((start) => cells.slice(start, start + 4).join(''))
}

test('lights the dither cells that the System defines for each thread status', () => {
  expect(rows('Running')).toEqual(['###.', '.#..', '#...', '...#'])
  expect(rows('Waiting')).toEqual(['#.#.', '.#.#', '#.#.', '.#.#'])
  expect(rows('Done')).toEqual(['####', '####', '####', '####'])
  expect(rows('Failed')).toEqual(['#..#', '.##.', '.##.', '#..#'])
  expect(rows('Idle')).toEqual(['....', '....', '....', '....'])
})

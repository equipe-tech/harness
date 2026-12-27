import { expect, test } from 'bun:test'

import { chartScale } from './chart-scale.ts'

test('drops the axis labels instead of the plot when a chart is narrow', () => {
  const chart = {
    type: 'line',
    unit: 'requests per second',
    goal: null,
    labels: ['Monday', 'Tuesday'],
    series: [{ name: 'Load', values: [10, 20] }],
  } as const

  const narrow = chartScale(chart, { width: 180, height: 150 })

  expect(narrow.labeled).toBe(false)
  expect([narrow.x(0), narrow.x(1)]).toEqual([6, 174])

  expect(chartScale(chart, { width: 700, height: 150 }).labeled).toBe(true)
})

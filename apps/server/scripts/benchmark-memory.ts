import { memoryUsage } from 'bun:jsc'

export const memoryMetric = process.platform === 'darwin' ? 'phys_footprint' : 'rss'

export const memoryBytes = () => {
  const { heapUsed } = process.memoryUsage()
  const { current, peak } = memoryUsage()

  return { heapUsed, rss: current, peakRss: peak }
}

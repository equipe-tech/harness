import type { ClaudeLaunch } from '../src/claude-process.ts'

export const command: ClaudeLaunch = {
  command: 'claude',
  args: [],
  cwd: process.cwd(),
  env: {},
  cacheTtl: '1h',
}

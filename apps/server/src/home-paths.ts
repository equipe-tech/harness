import { join, resolve } from 'node:path'

export const expandPath = (input: string, home: string) => {
  if (input === '~' || input.startsWith('~/')) {
    return join(home, input.slice(1))
  }

  return resolve(home, input)
}

export const shownPath = (path: string, home: string) => {
  if (path === home) {
    return '~'
  }

  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

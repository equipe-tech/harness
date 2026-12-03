import { isAbsolute, sep } from 'node:path'

export const filePath = (directory: string, path: string) =>
  isAbsolute(path) ? path : `${directory}${directory.endsWith(sep) ? '' : sep}${path}`

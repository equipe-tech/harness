import { messageFilePosition } from '@harness/contracts/message-file'

import { messageFileTarget } from '../workspace/message-file-target.ts'

const keyNames = new Map(
  Object.entries({
    '⌘': 'Command',
    '⌥': 'Option',
    '⇧': 'Shift',
    '⌃': 'Control',
    '⎋': 'Escape',
    '⏎': 'Return',
    '↵': 'Return',
    '↩': 'Return',
    '⌤': 'Enter',
    '⌫': 'Delete',
    '⌦': 'Forward Delete',
    '⇥': 'Tab',
    '⇪': 'Caps Lock',
    '⇞': 'Page Up',
    '⇟': 'Page Down',
    '↑': 'Up',
    '↓': 'Down',
    '←': 'Left',
    '→': 'Right',
  }),
)

const keySymbols = /[⌘⌥⇧⌃]+[↑↓←→]?|[⎋⏎↵⌤⌫⌦⇥⇪⇞⇟]|↩(?!\uFE0F)/gu

export const keyMatches = (text: string) => text.matchAll(keySymbols)

export const keyName = (symbol: string) => keyNames.get(symbol) ?? symbol

const baseName = (path: string) =>
  path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)

const filePosition = new RegExp(`${messageFilePosition.source}$`, 'u')

const lineEnd = /-L?(\d+)(?:C\d+)?$/u

type SpokenFile = { readonly name: string; readonly lines: ReadonlyArray<string> }

const spokenFile = (url: string): SpokenFile | undefined => {
  const target = messageFileTarget(url)

  if (target === undefined) {
    return undefined
  }

  const last = lineEnd.exec(filePosition.exec(url)?.[0] ?? '')?.[1]
  const first = target.line === undefined ? [] : [String(target.line)]

  return {
    name: baseName(target.path).normalize('NFC'),
    lines: last === undefined ? first : [...first, last],
  }
}

const normalizedPath = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//u, '')

export const labelledFile = (label: string, url: string): SpokenFile | undefined => {
  const destination = messageFileTarget(url)
  const shown = messageFileTarget(label.trim()) ?? { path: label.trim(), line: undefined }

  if (destination === undefined || shown.path === '') {
    return undefined
  }

  const path = normalizedPath(destination.path)
  const labelPath = normalizedPath(shown.path)
  const samePath = path === labelPath || path.endsWith(`/${labelPath}`)
  const sameLine = shown.line === undefined || shown.line === destination.line

  return samePath && sameLine ? spokenFile(url) : undefined
}

type NamePart = { readonly text: string; readonly shown: boolean }

const lineWord = (index: number, count: number) => {
  if (index > 0) {
    return 'to'
  }

  return count > 1 ? 'lines' : 'line'
}

export const fileParts = ({ name, lines }: SpokenFile): ReadonlyArray<NamePart> => [
  { text: name, shown: true },
  ...lines.flatMap((line, index) => [
    { text: lineWord(index, lines.length), shown: false },
    { text: line, shown: true },
  ]),
]

const longestAddress = 32

const unescaped = (text: string) => {
  try {
    return decodeURIComponent(text).replaceAll(/\p{Cc}+/gu, ' ')
  } catch {
    return text
  }
}

const projectPath = (site: string, path: ReadonlyArray<string>) => {
  const dash = site === 'GitLab' ? path.indexOf('-') : -1

  if (dash > 0) {
    return { project: path.slice(0, dash), page: path.slice(dash + 1) }
  }

  const length = site === 'GitLab' ? path.length : 2

  return { project: path.slice(0, length), page: path.slice(length) }
}

const pageNames = new Map(
  Object.entries({
    pull: (repository: string, id: string) => `${repository} pull request ${id}`,
    merge_requests: (repository: string, id: string) => `${repository} merge request ${id}`,
    issues: (repository: string, id: string) => `${repository} issue ${id}`,
    commit: (repository: string, id: string) => `${repository} commit ${id.slice(0, 7)}`,
  }),
)

const codeHosts = new Map([
  ['github.com', 'GitHub'],
  ['gitlab.com', 'GitLab'],
])

const sourceControlPlace = (host: string, path: ReadonlyArray<string>) => {
  const site = codeHosts.get(host)

  if (site === undefined || path.length === 0) {
    return undefined
  }

  const { project, page } = projectPath(site, path)
  const [kind = '', id, ...rest] = page
  const repository = project.at(-1) ?? ''
  const named = pageNames.get(kind)

  if (named !== undefined && id !== undefined) {
    return named(repository, id)
  }

  const file = kind === 'blob' ? rest.at(-1) : undefined

  return file === undefined ? `${repository} on ${site}` : `${unescaped(file)} in ${repository}`
}

const webAddress = (href: string) => {
  const url = URL.parse(href)

  return url?.protocol === 'https:' || url?.protocol === 'http:' ? url : undefined
}

export const addressWords = (label: string, href: string) => {
  const url = webAddress(href)

  if (url === undefined || ![label, `http://${label}`, `https://${label}`].includes(href)) {
    return undefined
  }

  const host = url.hostname.replace(/^www\./u, '')
  const path = url.pathname.split('/').filter((segment) => segment !== '')
  const place = sourceControlPlace(host, path)

  if (place !== undefined) {
    return place
  }

  const [segment] = path

  const whole =
    path.length === 1 &&
    url.search === '' &&
    url.hash === '' &&
    `${host}/${segment}`.length <= longestAddress

  return whole && segment !== undefined ? `${host}/${unescaped(segment)}` : host
}

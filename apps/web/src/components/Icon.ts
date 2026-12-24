import type { Html } from 'effect/ui/html'

const marks = {
  Codex:
    'M20.5624 10.1875C20.8124 9.5 20.8749 8.8125 20.8124 8.125C20.7499 7.4375 20.4999 6.75 20.1874 6.125C19.6249 5.1875 18.8124 4.4375 17.8749 4C16.8749 3.5625 15.8124 3.4375 14.7499 3.6875C14.2499 3.1875 13.6874 2.75 13.0624 2.4375C12.4374 2.125 11.6874 2 10.9999 2C9.9374 2 8.8749 2.3125 7.9999 2.9375C7.1249 3.5625 6.4999 4.4375 6.1874 5.4375C5.4374 5.625 4.8124 5.9375 4.1874 6.3125C3.6249 6.75 3.1874 7.3125 2.8124 7.875C2.24991 8.8125 2.06241 9.875 2.18741 10.9375C2.31241 12 2.7499 13 3.4374 13.8125C3.1874 14.5 3.1249 15.1875 3.1874 15.875C3.2499 16.5625 3.4999 17.25 3.8124 17.875C4.3749 18.8125 5.1874 19.5625 6.1249 20C7.1249 20.4375 8.1874 20.5625 9.2499 20.3125C9.7499 20.8125 10.3124 21.25 10.9374 21.5625C11.5624 21.875 12.3124 22 12.9999 22C14.0624 22 15.1249 21.6875 15.9999 21.0625C16.8749 20.4375 17.4999 19.5625 17.8124 18.5625C18.4999 18.4375 19.1874 18.125 19.7499 17.6875C20.3124 17.25 20.8124 16.75 21.1249 16.125C21.6874 15.1875 21.8749 14.125 21.7499 13.0625C21.6249 12 21.2499 11 20.5624 10.1875ZM13.0624 20.6875C12.0624 20.6875 11.3124 20.375 10.6249 19.8125C10.6249 19.8125 10.6874 19.75 10.7499 19.75L14.7499 17.4375C14.8749 17.375 14.9374 17.3125 14.9999 17.1875C15.0624 17.0625 15.0624 17 15.0624 16.875V11.25L16.7499 12.25V16.875C16.8124 19.0625 15.0624 20.6875 13.0624 20.6875ZM4.9999 17.25C4.5624 16.5 4.3749 15.625 4.5624 14.75C4.5624 14.75 4.6249 14.8125 4.6874 14.8125L8.6874 17.125C8.8124 17.1875 8.8749 17.1875 8.9999 17.1875C9.1249 17.1875 9.2499 17.1875 9.3124 17.125L14.1874 14.3125V16.25L10.1249 18.625C9.2499 19.125 8.2499 19.25 7.3124 19C6.3124 18.75 5.4999 18.125 4.9999 17.25ZM3.9374 8.5625C4.3749 7.8125 5.0624 7.25 5.8749 6.9375V7.0625V11.6875C5.8749 11.8125 5.8749 11.9375 5.9374 12C5.9999 12.125 6.0624 12.1875 6.1874 12.25L11.0624 15.0625L9.3749 16.0625L5.3749 13.75C4.4999 13.25 3.8749 12.4375 3.6249 11.5C3.3749 10.5625 3.4374 9.4375 3.9374 8.5625ZM17.7499 11.75L12.8749 8.9375L14.5624 7.9375L18.5624 10.25C19.1874 10.625 19.6874 11.125 19.9999 11.75C20.3124 12.375 20.4999 13.0625 20.4374 13.8125C20.3749 14.5 20.1249 15.1875 19.6874 15.75C19.2499 16.3125 18.6874 16.75 17.9999 17V12.25C17.9999 12.125 17.9999 12 17.9374 11.9375C17.9374 11.9375 17.8749 11.8125 17.7499 11.75ZM19.4374 9.25C19.4374 9.25 19.3749 9.1875 19.3124 9.1875L15.3124 6.875C15.1874 6.8125 15.1249 6.8125 14.9999 6.8125C14.8749 6.8125 14.7499 6.8125 14.6874 6.875L9.8124 9.6875V7.75L13.8749 5.375C14.4999 5 15.1874 4.875 15.9374 4.875C16.6249 4.875 17.3124 5.125 17.9374 5.5625C18.4999 6 18.9999 6.5625 19.2499 7.1875C19.4999 7.8125 19.5624 8.5625 19.4374 9.25ZM8.9374 12.75L7.2499 11.75V7.0625C7.2499 6.375 7.4374 5.625 7.8124 5.0625C8.1874 4.4375 8.7499 4 9.3749 3.6875C9.9999 3.375 10.7499 3.25 11.4374 3.375C12.1249 3.4375 12.8124 3.75 13.3749 4.1875C13.3749 4.1875 13.3124 4.25 13.2499 4.25L9.2499 6.5625C9.1249 6.625 9.0624 6.6875 8.9999 6.8125C8.9374 6.9375 8.9374 7 8.9374 7.125V12.75ZM9.8124 10.75L11.9999 9.5L14.1874 10.75V13.25L11.9999 14.5L9.8124 13.25V10.75Z',
  Claude:
    'M13.827 3.52h3.603L24 20h-3.603zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z',
}

const paths = {
  newChat:
    'M12 20H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h8m2-1 5 5M9 15l1-4 8-8a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2l-8 8-4 1Z',
  inbox: 'M3 13h5l1.5 3h5l1.5-3h5M3 13l3-8h12l3 8v6H3v-6Z',
  list: 'M4 7h16M7 12h10M10 17h4',
  search: 'M21 21l-5-5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  plus: 'M12 4v16M4 12h16',
  folder: 'M3 6h7l2 2h9v12H3V6Z',
  folderPlus: 'M3 6h7l2 2h9v12H3V6Zm9 5v6m-3-3h6',
  branch:
    'M6 7v10m0-10a2 2 0 1 1 0-4 2 2 0 0 1 0 4Zm0 14a2 2 0 1 1 0-4 2 2 0 0 1 0 4ZM18 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4Zm0 0v2a4 4 0 0 1-4 4H6',
  stack: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  columns: 'M3 5h18v14H3V5Zm9 0v14',
  fileTree: 'M4 4v13h5M4 8h5M12 5h8v6h-8V5Zm0 9h8v6h-8v-6Z',
  foldAll: 'm7 20 5-5 5 5M7 4l5 5 5-5',
  unfoldAll: 'm7 15 5 5 5-5M7 9l5-5 5 5',
  arrowRight: 'M5 12h14m-6-6 6 6-6 6',
  lock: 'M7 11h10v9H7v-9Zm2 0V8a3 3 0 0 1 6 0v3',
  repository:
    'M5 18.5v-14A1.5 1.5 0 0 1 6.5 3H19v14H6.5A1.5 1.5 0 0 0 5 18.5Zm0 0A1.5 1.5 0 0 0 6.5 20H9m4 0h6v-3M9 17v5l2-1.5 2 1.5v-5',
  alert: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17ZM12 8v5m0 3h.01',
  screen: 'M3 4h18v13H3V4Zm9 13v3m-4 0h8',
  server:
    'M5 4h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 8h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2ZM7 8h1m-1 8h1',
  importFile: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  exportFile: 'M12 15V3m-5 5 5-5 5 5M4 15v5h16v-5',
  send: 'M12 20V4m-6 6 6-6 6 6',
  stop: 'M7.5 7.5h9v9h-9z',
  panel: 'M3 5h18v14H3V5Zm6 0v14',
  panelRight: 'M3 5h18v14H3V5Zm12 0v14',
  close: 'm6 6 12 12M18 6 6 18',
  command: 'M9 9H6a2 2 0 1 1 2-2v10a2 2 0 1 1-2-2h12a2 2 0 1 1-2 2V7a2 2 0 1 1 2 2H9Z',
  chevronDown: 'm7 10 5 5 5-5',
  chevronUp: 'm7 14 5-5 5 5',
  chevronLeft: 'm14 7-5 5 5 5',
  chevronRight: 'm10 7 5 5-5 5',
  copy: 'M9 9h11v11H9V9Zm-4 6V4h11',
  wrapLines: 'M3 5h18M3 11h14a3.5 3.5 0 0 1 0 7h-5m3-3-3 3 3 3M3 18h4',
  pin: 'M9 4h6l-1 6 3 3v1H7v-1l3-3-1-6Zm3 10v6',
  sliders: 'M4 7h16M4 17h16M15 4.5v5M9 14.5v5',
  play: 'M7 4.5v15L19 12 7 4.5Z',
  bellOff:
    'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7m4 14.7a1.94 1.94 0 0 0 3.4 0M2 2l20 20',
  expand: 'M14 4h6v6m0-6-6 6M10 20H4v-6m0 6 6-6',
  collapse: 'M20 10h-6V4m0 6 6-6M4 14h6v6m0-6-6 6',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  circle: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z',
  circleCheck: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Zm-3.5-8.25 2.5 2.5 4.5-5',
  bolt: 'M13 3 5 13.5h6L11 21l8-10.5h-6L13 3Z',
  enter: 'M19 5v6a3 3 0 0 1-3 3H6m3.5-3.5L6 14l3.5 3.5',
  terminal: 'M4 5h16v14H4V5Zm3.5 4.5 3 2.5-3 2.5m5 0h4',
  file: 'M7 3h7l4 4v14H7V3Zm7 0v4h4m-8 5h5m-5 4h5',
  fileBlank: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4',
  fileCode:
    'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4M10 12.5 8 15l2 2.5m4-5 2 2.5-2 2.5',
  package:
    'M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73ZM12 22V12M3.3 7l7.703 4.734a2 2 0 0 0 1.994 0L20.7 7M7.5 4.27l9 5.15',
  database: 'M3 5a9 3 0 1 0 18 0 9 3 0 1 0-18 0Zm0 0v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0',
  pen: 'M4 20h4L19 9l-4-4L4 16v4Zm9-13 4 4',
  thought: 'M5 5h14v10h-9l-4 4v-4H5V5Z',
  question:
    'M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1 1-1.1 1.8m0 3h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z',
  delegate: 'M4 12h10m-4-4 4 4-4 4m4-11h6v14h-6',
  script: 'm8 8-4 4 4 4m8-8 4 4-4 4m-6 3 4-14',
  history: 'M12 7v5l3 2M3.5 12a8.5 8.5 0 1 0 2.6-6.1M3 4v4h4',
  retry: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  compact: 'M4 9h16M4 15h16M9 3l3 3 3-3M9 21l3-3 3 3',
  tool: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  archive: 'M3.5 4.5h17v4h-17v-4Zm1.5 4v11h14v-11M10 12.5h4',
  unarchive: 'M3.5 4.5h17v4h-17v-4Zm1.5 4v11h14v-11M12 17v-5.5M9.5 14l2.5-2.5 2.5 2.5',
  crop: 'M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2',
  imageEdit:
    'M12 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7m-1.5-9.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 8.5-8.5Z',
  grip: 'M9 5.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM9 12.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM9 19.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM15 5.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM15 12.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM15 19.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z',
  remove: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17ZM9.5 9.5l5 5m0-5-5 5',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
  more: 'M5.5 12.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm6.5 0a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm6.5 0a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z',
  worktree:
    'M7 7.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm10 0a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm-5 13a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM7 7.5v1a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3v-1m-5 4v5',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-18a13 13 0 0 0 0 18m0-18a13 13 0 0 1 0 18M3 12h18',
  pullRequest:
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v12M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5-15h3a2 2 0 0 1 2 2v7',
  pullRequestDraft:
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v12M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0-10v-1m0-4V5',
  pullRequestMerged:
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 21V9a9 9 0 0 0 9 9',
  pullRequestClosed:
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v12M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0-6v-3.5M21 3l-6 6m6 0-6-6',
  issueOpen: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Zm0-7.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
  issueNotPlanned: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17ZM6 18 18 6',
  commit: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-9-3h6m6 0h6',
}

export type IconName = keyof typeof paths

const iconAttributes = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.5',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const

export const icon = <M>(h: Html.H<M>, name: IconName) =>
  h.svg.class('icon').attrs(iconAttributes).children(h.path.attr('d', paths[name]))

const svgNamespace = 'http://www.w3.org/2000/svg'

export const iconElement = (document: Document, name: IconName) => {
  const svg = document.createElementNS(svgNamespace, 'svg')
  const path = document.createElementNS(svgNamespace, 'path')

  svg.setAttribute('class', 'icon')

  for (const [attribute, value] of Object.entries(iconAttributes)) {
    svg.setAttribute(attribute, value)
  }

  path.setAttribute('d', paths[name])

  svg.append(path)

  return svg
}

const gitHubPath =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z'

export const gitHubMark = <M>(h: Html.H<M>) =>
  h.svg
    .class('icon github-mark')
    .attrs({ viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' })
    .children(h.path.attr('d', gitHubPath))

export const brandMark = <M>(h: Html.H<M>) =>
  h.svg
    .class('brand-mark')
    .attrs({ viewBox: '3 3 42 42', fill: 'currentColor', 'aria-hidden': 'true' })
    .children(
      h.path.attr(
        'd',
        'M29 3.604A21 21 0 0 1 29 44.396V29L19 33V44.396A21 21 0 0 1 19 3.604V19L29 15Z',
      ),
    )

type ProviderMark = keyof typeof marks

const providerAttributes = (provider: ProviderMark) =>
  ({
    viewBox: '0 0 24 24',
    fill: 'currentColor',
    'fill-rule': provider === 'Claude' ? 'evenodd' : undefined,
    'aria-hidden': 'true',
  }) as const

const providerClass = (provider: ProviderMark) => `icon provider-${provider.toLowerCase()}`

export const providerIcon = <M>(h: Html.H<M>, provider: ProviderMark) =>
  h.svg
    .class(providerClass(provider))
    .attrs(providerAttributes(provider))
    .children(h.path.attr('d', marks[provider]))

export const providerIconElement = (document: Document, provider: ProviderMark) => {
  const svg = document.createElementNS(svgNamespace, 'svg')
  const path = document.createElementNS(svgNamespace, 'path')

  svg.setAttribute('class', providerClass(provider))

  for (const [attribute, value] of Object.entries(providerAttributes(provider))) {
    if (value !== undefined) {
      svg.setAttribute(attribute, value)
    }
  }

  path.setAttribute('d', marks[provider])

  svg.append(path)

  return svg
}

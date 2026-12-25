export type HighlightInput = {
  readonly language: string
  readonly sources: ReadonlyArray<string>
}

export type ColoredCode = {
  readonly language: string
  readonly source: string
  readonly runs: Uint32Array<ArrayBuffer>
}

type CodeToken = { readonly text: string; readonly syntax: string | undefined }

export type CodeLine = ReadonlyArray<CodeToken>

const languages = new Map<string, string>([
  ['css', 'css'],
  ['diff', 'diff'],
  ['patch', 'diff'],
  ['go', 'go'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['json5', 'json'],
  ['python', 'python'],
  ['py', 'python'],
  ['rust', 'rust'],
  ['rs', 'rust'],
  ['shellscript', 'shellscript'],
  ['bash', 'shellscript'],
  ['sh', 'shellscript'],
  ['shell', 'shellscript'],
  ['zsh', 'shellscript'],
  ['console', 'shellscript'],
  ['terminal', 'shellscript'],
  ['sql', 'sql'],
  ['toml', 'toml'],
  ['tsx', 'tsx'],
  ['jsx', 'tsx'],
  ['typescript', 'typescript'],
  ['ts', 'typescript'],
  ['cts', 'typescript'],
  ['mts', 'typescript'],
  ['js', 'typescript'],
  ['javascript', 'typescript'],
  ['mjs', 'typescript'],
  ['cjs', 'typescript'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
])

const syntaxColors = [
  ['#6a737d', 'syntax-comment'],
  ['#79b8ff', 'syntax-constant'],
  ['#b392f0', 'syntax-entity'],
  ['#85e89d', 'syntax-tag'],
  ['#f97583', 'syntax-keyword'],
  ['#9ecbff', 'syntax-string'],
  ['#ffab70', 'syntax-variable'],
  ['#fdaeb7', 'syntax-invalid'],
  ['#dbedff', 'syntax-regexp'],
  ['#d1d5da', 'syntax-bracket'],
] as const

const fontStyles = [
  [1, 'syntax-italic'],
  [2, 'syntax-bold'],
  [4, 'syntax-underline'],
  [8, 'syntax-strike'],
] as const

const colorCodes = new Map<string, number>(syntaxColors.map(([color], index) => [color, index + 1]))

export const coloredLineLimit = 1000

const fontStyleBits = 4
const syntaxBits = 8

export const codeRun = (length: number, color: string | undefined, fontStyle = 0) =>
  ((length << syntaxBits) |
    ((colorCodes.get(color?.toLowerCase() ?? '') ?? 0) << fontStyleBits) |
    (fontStyle & 15)) >>>
  0

const syntaxNames = Array.from({ length: 1 << syntaxBits }, (_, code) => {
  const names = [
    syntaxColors[(code >> fontStyleBits) - 1]?.[1],
    ...fontStyles.map(([bit, name]) => ((code & bit) === 0 ? undefined : name)),
  ].filter((name) => name !== undefined)

  return names.length === 0 ? undefined : names.join(' ')
})

export const codeLanguage = (name: string | null) =>
  name === null ? undefined : languages.get(name.toLowerCase())

export const codeSource = (code: string) => code.replaceAll('\r\n', '\n')

const plainLine = (text: string): CodeLine => (text === '' ? [] : [{ text, syntax: undefined }])

export const codeLines = (
  source: string,
  colored: ColoredCode | undefined,
): ReadonlyArray<CodeLine> => {
  const lines = source.split('\n')

  if (colored === undefined) {
    return lines.map(plainLine)
  }

  const { runs } = colored
  const known = colored.source === source ? lines : colored.source.split('\n')
  let next = 0
  let matching = true

  const tokensOf = (text: string) => {
    const tokens: Array<CodeToken> = []
    let offset = 0

    while (offset < text.length) {
      const run = runs[next++] ?? codeRun(text.length, undefined)
      const end = offset + (run >>> syntaxBits)

      tokens.push({ text: text.slice(offset, end), syntax: syntaxNames[run & 255] })

      offset = end
    }

    return tokens
  }

  return lines.map((line, index) => {
    const previous = known[index]

    if (!matching || previous === undefined) {
      return plainLine(line)
    }

    if (line === previous) {
      return tokensOf(line)
    }

    matching = false

    return line.startsWith(previous)
      ? [...tokensOf(previous), ...plainLine(line.slice(previous.length))]
      : plainLine(line)
  })
}

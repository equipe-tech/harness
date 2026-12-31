import { isAbsolute, resolve } from 'node:path'

export type WorktreeAddition = {
  readonly path: string
  readonly exact: boolean
  readonly branch: string | undefined
}

const pieces =
  /\\\r?\n|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[\n;&|()]+|[^\S\n]+|[^\s'"\\;&|()]+|['"\\]/gu

const valuedGitOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])

const expanded = /[$`]/u

const unquoted = (piece: string) => {
  if (piece.length > 1 && /^['"]/u.test(piece)) {
    const text = piece.slice(1, -1)

    return piece.startsWith("'") ? text : text.replaceAll(/\\(["\\$`])/gu, '$1')
  }

  return piece.length > 1 && piece.startsWith('\\') ? piece.slice(1) : piece
}

const shellSteps = (command: string) => {
  const steps: Array<ReadonlyArray<string>> = []
  let words: Array<string> = []
  let word: string | undefined

  const endWord = () => {
    if (word !== undefined) {
      words.push(word)

      word = undefined
    }
  }

  const endStep = () => {
    endWord()

    steps.push(words)

    words = []
  }

  for (const [piece] of command.matchAll(pieces)) {
    if (/^\\\r?\n/u.test(piece)) {
      continue
    }

    if (/^[\n;&|()]/u.test(piece)) {
      endStep()
    } else if (/^\s/u.test(piece)) {
      endWord()
    } else {
      word = (word ?? '') + unquoted(piece)
    }
  }

  endStep()

  return steps
}

const addArguments = (words: ReadonlyArray<string>) => {
  const git = words.findIndex((word) => word === 'git' || word.endsWith('/git'))

  if (git === -1) {
    return undefined
  }

  let index = git + 1
  let word = words[index]

  while (word?.startsWith('-')) {
    index += valuedGitOptions.has(word) ? 2 : 1

    word = words[index]
  }

  return word === 'worktree' && words[index + 1] === 'add' ? words.slice(index + 2) : undefined
}

const comparablePath = (raw: string) => {
  if (isAbsolute(raw) && !expanded.test(raw)) {
    return { path: resolve(raw), exact: true }
  }

  const segments = raw.split('/').filter(Boolean)

  const unknown = segments.findLastIndex(
    (segment) =>
      segment === '.' || segment === '..' || segment.startsWith('~') || expanded.test(segment),
  )

  return { path: segments.slice(unknown + 1).join('/'), exact: false }
}

const parsedArguments = (words: ReadonlyArray<string>) => {
  let path: string | undefined
  let branch: string | undefined

  for (let index = 0; index < words.length; index++) {
    const word = words[index] ?? ''
    const named = /^-[dfq]*[bB](.*)$/u.exec(word)

    if (named) {
      branch = named[1] || words[++index]
    } else if (word === '--reason') {
      index++
    } else if (!word.startsWith('-')) {
      path ??= word
    }
  }

  return { path, branch }
}

const addition = (words: ReadonlyArray<string>): ReadonlyArray<WorktreeAddition> => {
  const { path, branch } = parsedArguments(addArguments(words) ?? [])

  return path === undefined
    ? []
    : [
        {
          ...comparablePath(path),
          branch: branch === undefined || expanded.test(branch) ? undefined : branch,
        },
      ]
}

export const worktreeAdditions = (command: string): ReadonlyArray<WorktreeAddition> =>
  command.includes('worktree') ? shellSteps(command).flatMap(addition) : []

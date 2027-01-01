import { messageFilePath, messageFilePosition } from '@harness/contracts/message-file'

const position = new RegExp(`${messageFilePosition.source}$`, 'u')

const explicitPath = /^(?:\.{1,2}\/|\/(?!\/)|[a-z]:[\\/])/iu

const filename = /(?:^|\/)(?:[^/]+\.[a-z0-9]{1,12}|Makefile|Dockerfile|LICENSE|README)$/iu

const bareFile =
  /^(?:[\w.-]+\.(?:[cm]?[jt]sx?|jsonc?|mdx?|html?|s?css|less|yml|yaml|toml|lock|txt|csv|tsv|pdf|png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|mov|m4v|mp3|m4a|wav|ogg|ogv|flac|py|rs|go|java|swift|cpp|hpp|[ch]|sql|rb|sh|vue|svelte|xml|wasm)|Makefile|Dockerfile|LICENSE|README)$/iu

const inlinePath = (value: string) =>
  !/[\s`<>"'|*()]/u.test(value) &&
  (value.includes('/') ? filename.test(value) : bareFile.test(value))

const unsafePath = /^(?:[/\\]{2}|[a-z][\w+.-]*:(?![\\/]))|[\p{Cc}\p{Cf}]/iu

const pathCandidate = (path: string) =>
  !unsafePath.test(path) &&
  !/[/\\]$/u.test(path) &&
  (explicitPath.test(path) || filename.test(path))

export const messageFileTarget = (value: string, inline = false) => {
  const suffix = position.exec(value)

  const base = suffix ? value.slice(0, suffix.index) : value

  if (inline && !inlinePath(base)) {
    return
  }

  const path = messageFilePath(base)

  if (!path || !pathCandidate(path)) {
    return
  }

  return {
    path,
    line: suffix ? Number(suffix[1]) : undefined,
    column: suffix?.[2] ? Number(suffix[2]) : undefined,
  }
}

const prosePath =
  /(?<![\w.:/@-])(?:file:\/\/\/|[\w.-]*\/|(?=[\w.-]+\.[a-zA-Z0-9]+(?:#L|:)\d))[\w.%/@+-]+\.[a-zA-Z0-9]{1,12}/u

export const proseFilePattern = new RegExp(
  String.raw`${prosePath.source}(?:${messageFilePosition.source})?(?![\w/:-]|\.\w)`,
  'gu',
)

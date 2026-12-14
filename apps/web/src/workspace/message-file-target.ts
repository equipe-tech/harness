import { messageFilePosition } from '@harness/contracts/message-file'
import { Option, Schema } from 'effect'

const decode = Schema.decodeUnknownOption(Schema.StringFromUriComponent)

const position = new RegExp(`${messageFilePosition.source}$`, 'u')

const explicitPath = /^(?:\.{1,2}\/|\/(?!\/)|[a-z]:[\\/])/iu

const filename = /(?:^|\/)(?:[^/]+\.[a-z0-9]{1,12}|Makefile|Dockerfile|LICENSE|README)$/iu

const bareFile =
  /^(?:[\w.-]+\.(?:[cm]?[jt]sx?|jsonc?|mdx?|html?|s?css|less|yml|yaml|toml|lock|txt|csv|tsv|pdf|png|jpe?g|gif|webp|avif|bmp|svg|py|rs|go|java|swift|cpp|hpp|[ch]|sql|rb|sh|vue|svelte|xml|wasm)|Makefile|Dockerfile|LICENSE|README)$/iu

const inlinePath = (value: string) =>
  !/[\s`<>"'|*()]/u.test(value) &&
  (value.includes('/') ? filename.test(value) : bareFile.test(value))

const unsafePath = /^(?:[/\\]{2}|[a-z][\w+.-]*:(?![\\/]))|[\p{Cc}\p{Cf}]/iu

const filePath = (value: string) => {
  const path = value
    .replace(/^file:\/\/(?:localhost)?(?=\/)/iu, '')
    .replace(/^\/(?=[a-z]:\/)/iu, '')

  if (!path || /^(?:[?#]|[a-z][\w+.-]+:)/iu.test(path) || /%2f|%5c/iu.test(path)) {
    return
  }

  return path.includes('%') ? Option.getOrUndefined(decode(path)) : path
}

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

  const path = filePath(base)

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

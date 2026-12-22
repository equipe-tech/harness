import { Effect, Option } from 'effect'

const opening = /^---[ \t]*\r?\n/u

const block = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/u

export const opensFrontMatter = (text: string) => opening.test(text)

export const frontMatterBlock = (text: string) =>
  Option.map(Option.fromNullishOr(block.exec(text)), (match) => ({
    yaml: match[1] ?? '',
    length: match[0].length,
    body: text.slice(match[0].length),
  }))

export const parseYaml = (yaml: string) => Effect.try(() => Bun.YAML.parse(yaml))

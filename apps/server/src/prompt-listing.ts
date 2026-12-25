import { clippedText } from './clipped-text.ts'

const descriptionLimit = 1024

const entriesLimit = 32 * 1024

export const escapeXml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

export const shortDescription = (text: string) => clippedText(text, descriptionLimit)

export const fittingEntries = (entries: ReadonlyArray<string>) => {
  const kept: Array<string> = []
  let size = 0

  for (const entry of entries) {
    size += entry.length + 1

    if (size > entriesLimit) {
      break
    }

    kept.push(entry)
  }

  return kept
}

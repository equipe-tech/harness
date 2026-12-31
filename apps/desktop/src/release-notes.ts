const entities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['#39', "'"],
  ['nbsp', ' '],
])

const blockTag = /^<\/?(?:p|h[1-6]|ul|ol|li|div|br)\b/i

type Notes = string | ReadonlyArray<{ readonly note: string | null }> | null | undefined

export const releaseNotesText = (notes: Notes) => {
  const html =
    typeof notes === 'string' ? notes : (notes ?? []).map(({ note }) => note ?? '').join('\n')

  const lines = html
    .replaceAll(/(<[^>]*>)\s+(?=(<[^>]*>))/g, (_match, before: string, after: string) =>
      blockTag.test(before) || blockTag.test(after) ? before : `${before} `,
    )
    .replaceAll(/<li[^>]*>/gi, '\n- ')
    .replaceAll(/<br\s*\/?>|<\/(?:p|h[1-6]|ul|ol|div)>/gi, '\n')
    .replaceAll(/<[^>]*>/g, '')
    .replaceAll(
      /&(amp|lt|gt|quot|apos|#39|nbsp);/g,
      (_match, name: string) => entities.get(name) ?? '',
    )
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== ''))

  const text = lines.join('\n').trim().slice(0, 8000)

  return text === '' ? null : text
}

export const releaseUrl = (version: string) =>
  `https://github.com/equipe-tech/harness/releases/tag/v${version}`

export const clippedText = (text: string, limit: number) =>
  text.length > limit
    ? `${text
        .slice(0, limit - 1)
        .replace(/\p{Cs}$/u, '')
        .trimEnd()}…`
    : text

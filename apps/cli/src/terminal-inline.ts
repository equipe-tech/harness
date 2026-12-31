export const terminalInline = (text: string) =>
  text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    if (char === '\n') {
      return String.raw`\n`
    }

    const hex = (char.codePointAt(0) ?? 0).toString(16)

    return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
  })

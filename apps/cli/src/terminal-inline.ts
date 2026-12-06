export const terminalInline = (text: string) =>
  text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === '\n' ? String.raw`\n` : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

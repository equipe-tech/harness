export const withoutBrackets = (text: string) =>
  text.replaceAll('[', String.raw`\u005b`).replaceAll(']', String.raw`\u005d`)

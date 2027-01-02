import type { Schema } from 'effect'

export const quotedJson = (value: Schema.Json) =>
  JSON.stringify(value).replaceAll(
    /[\u007f-\u009f\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

export const quotedText = (text: string) => quotedJson(text)

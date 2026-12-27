export const pageAnswerLength = 10_000

export type PageTheme = {
  readonly _tag: 'Theme'
  readonly scheme: string
  readonly variables: Readonly<Record<string, string>>
}

export type PageInput = PageTheme | { readonly _tag: 'Render'; readonly html: string }

export type PageOutput =
  | { readonly _tag: 'Opened' }
  | { readonly _tag: 'Resized'; readonly height: number }
  | { readonly _tag: 'Answered'; readonly text: string }
  | { readonly _tag: 'Failed' }

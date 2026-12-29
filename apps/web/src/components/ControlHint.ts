export const namedHint = (label: string) => ({ 'aria-label': label, 'data-hint': label })

export const describedHint = (text: string | undefined) => ({
  'data-hint': text,
  'aria-description': text,
})

export const withoutHint = { 'data-hint': '' }

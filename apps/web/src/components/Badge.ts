type BadgeLook = {
  readonly variant?: 'default' | 'destructive' | 'outline'
  readonly size?: 'md' | 'sm'
  readonly glyph?: boolean
}

export const badgeClass = ({ variant = 'default', size = 'md', glyph = false }: BadgeLook) =>
  [
    'badge',
    variant !== 'default' && `badge-${variant}`,
    size !== 'md' && `badge-${size}`,
    glyph && 'badge-glyph',
  ]
    .filter(Boolean)
    .join(' ')

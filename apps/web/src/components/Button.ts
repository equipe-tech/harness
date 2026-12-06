type ButtonLook = {
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'link' | 'destructive'
  readonly size?: 'xs' | 'sm' | 'md' | 'lg'
  readonly iconOnly?: boolean
}

export const buttonClass = ({ variant = 'primary', size = 'sm', iconOnly = false }: ButtonLook) =>
  [
    'button',
    variant !== 'primary' && `button-${variant}`,
    size !== 'sm' && `button-${size}`,
    iconOnly && 'button-icon',
  ]
    .filter(Boolean)
    .join(' ')

type InputLook = { readonly size?: 'sm' | 'md' }

export const inputClass = ({ size = 'md' }: InputLook) =>
  size === 'md' ? 'input' : `input input-${size}`

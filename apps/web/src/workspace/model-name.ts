import { String } from 'effect'

const providerPrefix = /^(?:claude|gpt)[\s-]/iu

export const shortModelName = (name: string) => {
  const bare = name.replace(providerPrefix, '')

  if (bare === name) {
    return name
  }

  return bare
    .replace(/-\d{8}$/u, '')
    .replaceAll(/(\d)-(?=\d)/gu, '$1.')
    .split(/[\s-]/u)
    .map(String.capitalize)
    .join(' ')
}

import { Redacted } from 'effect'

const sessionKey = 'harness/session'

export const accessToken = () => {
  const value = localStorage.getItem(sessionKey)

  return value === null ? undefined : Redacted.make(value)
}

export const storeAccess = (session: string) => localStorage.setItem(sessionKey, session)

export const lockAccess = () => {
  localStorage.removeItem(sessionKey)

  location.replace('/locked')
}

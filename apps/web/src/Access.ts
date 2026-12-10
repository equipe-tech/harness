import { Redacted } from 'effect'

import { savedDraftsKey } from './workspace/saved-drafts.ts'

const sessionKey = 'harness/session'

export const accessToken = () => {
  const value = localStorage.getItem(sessionKey)

  return value === null ? undefined : Redacted.make(value)
}

export const storeAccess = (session: string) => localStorage.setItem(sessionKey, session)

export const lockAccess = () => {
  localStorage.removeItem(sessionKey)

  localStorage.removeItem(savedDraftsKey)

  location.replace('/locked')
}

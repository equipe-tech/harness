import { Equal, Redacted } from 'effect'

import { isSavedDraftKey, newChatDraftKey } from './workspace/saved-drafts.ts'

const sessionKey = 'harness/session'

const accessToken = () => {
  const value = localStorage.getItem(sessionKey)

  return value === null ? undefined : Redacted.make(value)
}

export const storeAccess = (session: string) => localStorage.setItem(sessionKey, session)

const guardedStorage = (active: () => boolean): Storage => {
  let ownedDraft: string | null = null

  const storage = (key?: string) => {
    if ((key === undefined || isSavedDraftKey(key)) && !active()) {
      throw new DOMException('The session has ended', 'InvalidStateError')
    }

    return localStorage
  }

  return {
    get length() {
      return localStorage.length
    },
    key: (index) => localStorage.key(index),
    clear: () => storage().clear(),
    getItem: (key) => {
      const value = storage(key).getItem(key)

      if (key === newChatDraftKey) {
        ownedDraft = value
      }

      return value
    },
    setItem: (key, value) => {
      storage(key).setItem(key, value)

      if (key === newChatDraftKey) {
        ownedDraft = value
      }
    },
    removeItem: (key) => {
      const store = storage(key)

      if (key !== newChatDraftKey || store.getItem(key) === ownedDraft) {
        store.removeItem(key)
      }

      if (key === newChatDraftKey) {
        ownedDraft = null
      }
    },
  }
}

export const openAccess = () => {
  const token = accessToken()
  const current = () => Equal.equals(token, accessToken())
  let ended = false

  const redirect = () => {
    ended = true

    location.replace('/locked')
  }

  window.addEventListener('storage', ({ storageArea, key }) => {
    if (storageArea === localStorage && (key === sessionKey || key === null) && !current()) {
      redirect()
    }
  })

  const clear = () => {
    if (current()) {
      localStorage.removeItem(sessionKey)

      Object.keys(localStorage)
        .filter(isSavedDraftKey)
        .forEach((key) => localStorage.removeItem(key))
    }

    redirect()
  }

  const lock = () => {
    if (ended) {
      return
    }

    ended = true

    if (navigator.locks) {
      void navigator.locks.request(newChatDraftKey, clear).catch(clear)
    } else {
      clear()
    }
  }

  return {
    token: () => token,
    lock,
    storage: guardedStorage(() => !ended && current()),
  }
}

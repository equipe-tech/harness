import { Option, Redacted, Schema } from 'effect'

import { isNewChatDraftKey, isSavedDraftKey, newChatDraftKey } from './workspace/saved-drafts.ts'

const sessionKey = 'harness/session'

const pairing = Schema.fromJsonString(
  Schema.Struct({ session: Schema.NonEmptyString, workspace: Schema.NonEmptyString }),
)

export const storeAccess = (session: string, workspace: string) =>
  localStorage.setItem(sessionKey, Schema.encodeSync(pairing)({ session, workspace }))

const guardedStorage = (active: () => boolean, prefix: string) => {
  const scoped = (key: string) => (isSavedDraftKey(key) ? prefix + key : key)
  const ownedDrafts = new Map<string, string | null>()

  const storage = (key?: string) => {
    if ((key === undefined || isSavedDraftKey(key)) && !active()) {
      throw new DOMException('The session has ended', 'InvalidStateError')
    }

    return localStorage
  }

  const guarded: Storage = {
    get length() {
      return localStorage.length
    },
    key: (index) => {
      const key = localStorage.key(index)

      if (!key || !prefix) {
        return key
      }

      return key.startsWith(prefix) ? key.slice(prefix.length) : isSavedDraftKey(key) ? null : key
    },
    clear: () => storage().clear(),
    getItem: (key) => {
      const value = storage(key).getItem(scoped(key))

      if (isNewChatDraftKey(key)) {
        ownedDrafts.set(key, value)
      }

      return value
    },
    setItem: (key, value) => {
      storage(key).setItem(scoped(key), value)

      if (isNewChatDraftKey(key)) {
        ownedDrafts.set(key, value)
      }
    },
    removeItem: (key) => {
      const store = storage(key)

      if (!isNewChatDraftKey(key) || store.getItem(scoped(key)) === ownedDrafts.get(key)) {
        store.removeItem(scoped(key))
      }

      ownedDrafts.delete(key)
    },
  }

  const ownsDraft = (key: string) => {
    const value = localStorage.getItem(scoped(key))

    return value === null || value === ownedDrafts.get(key)
  }

  return { storage: guarded, ownsDraft }
}

export const openAccess = () => {
  const saved = localStorage.getItem(sessionKey)
  const paired = Option.getOrUndefined(Schema.decodeUnknownOption(pairing)(saved))
  const token = saved === null ? undefined : Redacted.make(paired?.session ?? saved)
  const prefix = paired ? `harness/workspace/${paired.workspace}/` : ''
  const current = () => saved === localStorage.getItem(sessionKey)
  const lifetime = new AbortController()

  const redirect = () => {
    lifetime.abort()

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
        .filter((key) => key.startsWith(prefix) && isSavedDraftKey(key.slice(prefix.length)))
        .forEach((key) => localStorage.removeItem(key))
    }

    redirect()
  }

  const lock = () => {
    if (lifetime.signal.aborted) {
      return
    }

    lifetime.abort()

    if (navigator.locks) {
      void navigator.locks.request(newChatDraftKey, clear).catch(clear)
    } else {
      clear()
    }
  }

  return {
    signal: lifetime.signal,
    token: () => token,
    lock,
    ...guardedStorage(() => !lifetime.signal.aborted && current(), prefix),
  }
}

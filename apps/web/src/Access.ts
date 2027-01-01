import { WorkspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Option, Redacted, Schema } from 'effect'

import { isNewChatDraftKey, isSavedDraftKey, newChatDraftKey } from './workspace/saved-drafts.ts'

const sessionKey = 'harness/session'

const pairing = Schema.fromJsonString(
  Schema.Struct({
    session: Schema.NonEmptyString,
    workspace: Schema.NonEmptyString,
    environment: Schema.optionalKey(WorkspaceEnvironment),
  }),
)

const decodePairing = Schema.decodeUnknownOption(pairing)
const legacySession = Schema.is(Schema.String.check(Schema.isPattern(/^\d{13}\.[\w-]{43}$/u)))
const draftPrefix = (workspace: string) => `harness/workspace/${workspace}/`

const draftKeys = (prefix: string) =>
  Object.keys(localStorage).filter(
    (key) => key.startsWith(prefix) && isSavedDraftKey(key.slice(prefix.length)),
  )

const upgradeDrafts = (legacy: string, workspace: string) => {
  const previous = Option.getOrUndefined(decodePairing(localStorage.getItem(sessionKey)))

  if (previous?.workspace !== legacy || previous.environment || !legacySession(previous.session)) {
    return
  }

  const from = draftPrefix(legacy)
  const to = draftPrefix(workspace)

  for (const key of draftKeys(from)) {
    const target = to + key.slice(from.length)
    const value = localStorage.getItem(key)

    if (value !== null && localStorage.getItem(target) === null) {
      localStorage.setItem(target, value)
    }

    localStorage.removeItem(key)
  }
}

export const storeAccess = (
  session: string,
  workspace: string,
  environment?: typeof WorkspaceEnvironment.Type,
  legacy?: string | null,
) => {
  const saved = Schema.encodeSync(pairing)({
    session,
    workspace,
    ...(environment && { environment }),
  })

  if (environment && legacy && legacy !== workspace) {
    upgradeDrafts(legacy, workspace)
  }

  localStorage.setItem(sessionKey, saved)
}

const guardedStorage = (active: () => boolean, prefix: string): Storage => {
  const scoped = (key: string) => (isSavedDraftKey(key) ? prefix + key : key)
  const ownedDrafts = new Map<string, string | null>()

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
}

const needsBinding = (session: string | null) =>
  session !== null && (session.includes('.v1.') || session.trimStart().startsWith('{'))

const readPairing = (saved: string | null) => {
  const paired = Option.getOrUndefined(decodePairing(saved))
  const session = paired?.session ?? saved
  const invalid = !paired?.environment && needsBinding(session)
  const token = session === null || invalid ? undefined : Redacted.make(session)
  const prefix = paired ? draftPrefix(paired.workspace) : ''

  return { invalid, token, prefix, environment: paired?.environment }
}

export const openAccess = () => {
  const saved = localStorage.getItem(sessionKey)
  const { invalid, token, prefix, environment } = readPairing(saved)
  const current = () => saved === localStorage.getItem(sessionKey)
  const lifetime = new AbortController()

  lifetime.signal.addEventListener('abort', () => globalThis.harnessDesktop?.nodes?.revoke?.(), {
    once: true,
  })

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

      draftKeys(prefix).forEach((key) => localStorage.removeItem(key))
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

  if (invalid) {
    redirect()
  }

  return {
    signal: lifetime.signal,
    target:
      token && environment
        ? { _tag: 'Paired' as const, expected: environment.id, origin: location.origin, token }
        : { _tag: 'Local' as const, token },
    lock,
    redirect,
    storage: guardedStorage(() => !lifetime.signal.aborted && current(), prefix),
  }
}

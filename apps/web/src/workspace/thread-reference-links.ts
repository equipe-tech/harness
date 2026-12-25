import { ThreadId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'

const scheme = /^(\]\(\s*<?)thread:\/\/([\w~.!%*'-]+)\/?(?=[>)\s])/iu

export const threadDestination = (value: string) => value.replace(scheme, '$1?thread=$2')

export const threadHref = (id: ThreadId) => `?thread=${threadReferenceId(id)}`

export const threadLinkTarget = (url: string) => {
  const id = /^\/?\?/u.test(url)
    ? new URLSearchParams(url.slice(url.indexOf('?'))).get('thread')
    : null

  return id ? ThreadId.make(id) : undefined
}

export const mayLinkThread = (text: string) => /\]\(\s*<?(?:thread:\/\/|\/?\?thread=)/iu.test(text)

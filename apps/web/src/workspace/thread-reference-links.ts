import { ThreadId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'

const scheme = /^(\]\(\s*<?)thread:\/\/([\w~.!%*'-]+)\/?(?=[>)\s])/iu

export const threadDestination = (value: string) => value.replace(scheme, '$1?thread=$2')

export const threadHref = (id: ThreadId) => `?thread=${threadReferenceId(id)}`

export const threadLinkTarget = (url: string) => {
  const id = /^\/?\?/u.test(url)
    ? URL.parse(url, 'http://localhost')?.searchParams.get('thread')
    : undefined

  return id ? ThreadId.make(id) : undefined
}

export const mayLinkThread = (text: string) => /thread:\/\/|[?&;]thread=/iu.test(text)

const webLink = (text: string) => {
  const url = URL.parse(text)

  return url !== null &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password
    ? url
    : undefined
}

export const pairingUrl = (text: string) => {
  const url = webLink(text)

  return url?.protocol === 'http:' &&
    url.hostname === '127.0.0.1' &&
    url.pathname === '/pair' &&
    !url.search &&
    new URLSearchParams(url.hash.slice(1)).get('token')
    ? url
    : undefined
}

export const destination = (origin: string, text: string, frameName?: string) => {
  const url = webLink(text)

  if (url === undefined) {
    return 'Blocked'
  }

  return url.origin === origin && frameName !== 'harness-composer' ? 'Workspace' : 'Browser'
}

export const previewFrame = (origin: string, text: string) => {
  const url = URL.parse(text)

  return (
    text === 'about:srcdoc' ||
    text === `${origin}/visual-page` ||
    (url?.protocol === 'blob:' && url.origin === origin)
  )
}

export const serviceAction = (url: string, owned: boolean) => {
  if (owned && url === 'harness-service:install') {
    return 'install'
  }

  if (!owned && url === 'harness-service:restart') {
    return 'restart'
  }

  if (!owned && url === 'harness-service:uninstall') {
    return 'uninstall'
  }

  return undefined
}

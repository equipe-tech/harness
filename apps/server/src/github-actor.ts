const avatarUrl = (raw: string) => {
  const url = URL.parse(raw)

  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.hostname !== 'avatars.githubusercontent.com'
  ) {
    return null
  }

  url.searchParams.set('s', '40')

  return url.href
}

export const gitHubActor = (login: string, avatar: string) => ({
  login: login.replace(/\[bot\]$/u, ''),
  avatarUrl: avatarUrl(avatar),
})

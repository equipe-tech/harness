const urlPattern = /(?<![\w@/.-])https?:\/\/[^\s<>"'`]+/gu

const trailingPunctuation = '.,:;!?\'"*~'

const closingSurplus = (raw: string) => {
  const surplus = { ')': 0, ']': 0 }

  for (const char of raw) {
    if (char === ')' || char === ']') {
      surplus[char] += 1
    } else if (char === '(') {
      surplus[')'] -= 1
    } else if (char === '[') {
      surplus[']'] -= 1
    }
  }

  return surplus
}

const trimmedUrl = (raw: string) => {
  const surplus = closingSurplus(raw)
  let end = raw.length

  while (end > 0) {
    const last = raw.charAt(end - 1)

    if ((last === ')' || last === ']') && surplus[last] > 0) {
      surplus[last] -= 1
    } else if (!trailingPunctuation.includes(last)) {
      break
    }

    end -= 1
  }

  return raw.slice(0, end)
}

export function* messageUrls(text: string) {
  for (const match of text.matchAll(urlPattern)) {
    const url = trimmedUrl(match[0])

    if (URL.canParse(url) && url.length > 'https://'.length) {
      yield { start: match.index, url }
    }
  }
}

export const openWebLink = (address: string) => {
  const url = URL.parse(address)

  if (url?.protocol === 'http:' || url?.protocol === 'https:') {
    window.open(url.href, '_blank', 'noopener,noreferrer')
  }
}

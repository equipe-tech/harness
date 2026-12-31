const urlPattern = /(?<![\w@/.-])https?:\/\/[^\s<>"'`]+/giu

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

export function* messageUrls(text: string, context: 'Draft' | 'Prose' = 'Prose') {
  const standalone = context === 'Draft' ? text.trim() : undefined

  for (const match of text.matchAll(urlPattern)) {
    const url = standalone === match[0] ? match[0] : trimmedUrl(match[0])

    if (URL.canParse(url)) {
      yield { start: match.index, url }
    }
  }
}

export const openWebLink = (address: string, target = '_blank') => {
  const url = URL.parse(address)

  if (url?.protocol === 'http:' || url?.protocol === 'https:') {
    window.open(url.href, target, 'noopener,noreferrer')
  }
}

const query = /^(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$/u

const queryRest = /^[\p{L}\p{M}\p{N}_-]*/u

const boundary = /^(?:\s|\p{Ps}|(?=[\u3000-\u303f\uff00-\uffef،؛؟۔])[\p{P}\p{S}])$/u

const otherTrigger = /^[/@\p{Sc}]/u

const wordStart = (text: string, end: number) => {
  let start = end

  while (start > 0 && !/\s/u.test(text.charAt(start - 1))) {
    start -= 1
  }

  return start
}

export const opensPullRequest = (text: string, start: number) =>
  text.charAt(start) === '#' &&
  (start === 0 || boundary.test(text.charAt(start - 1))) &&
  !otherTrigger.test(text.charAt(wordStart(text, start)))

export const pullRequestTrigger = (before: string) => {
  const start = before.lastIndexOf('#')
  const typed = before.slice(start + 1)

  return start !== -1 && query.test(typed) && opensPullRequest(before, start)
    ? { character: '#' as const, start, query: typed }
    : undefined
}

export const pullRequestWordEnd = (text: string, from: number) =>
  from + (queryRest.exec(text.slice(from))?.[0].length ?? 0)

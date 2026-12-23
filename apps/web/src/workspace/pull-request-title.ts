const prefix = /^(?:[a-z]+(?:\([^)]*\))?!?:|\[[^\]]+\]:?)\s+(?=\S)/iu

export const titleParts = (title: string) => {
  const lead = prefix.exec(title)?.[0] ?? ''

  return { lead, rest: title.slice(lead.length) }
}

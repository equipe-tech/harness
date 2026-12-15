const maxListings = 32
const pathOverheadBytes = 64

type Listing = {
  readonly files: ReadonlyArray<string>
  readonly bytes: number
}

export const makeBranchFilesCache = (maxBytes: number) => {
  const listings = new Map<string, Listing>()
  let retainedBytes = 0

  const get = (key: string) => {
    const listing = listings.get(key)

    if (listing !== undefined) {
      listings.delete(key)

      listings.set(key, listing)
    }

    return listing?.files
  }

  const set = (key: string, files: ReadonlyArray<string>) => {
    if (listings.has(key)) {
      return
    }

    const bytes = files.reduce(
      (total, path) => total + pathOverheadBytes + path.length * 2,
      key.length * 2,
    )

    if (bytes > maxBytes) {
      return
    }

    for (const [oldest, listing] of listings) {
      if (listings.size < maxListings && retainedBytes + bytes <= maxBytes) {
        break
      }

      listings.delete(oldest)

      retainedBytes -= listing.bytes
    }

    listings.set(key, { files, bytes })

    retainedBytes += bytes
  }

  return { get, set }
}

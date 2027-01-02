import { fileRejection, pickedImages } from './attachment-draft.ts'
import type { FileRejection, PickedImage } from './attachment-draft.ts'
import { isImageFile, namesOnly, splitTransfer } from './attachment-files.ts'
import { becomesAttachment, isPasteAsTextShortcut } from './text-paste.ts'

export type AttachmentSupport = { readonly count: number; readonly images: boolean }

type Attached = {
  readonly picked: ReadonlyArray<PickedImage>
  readonly rejected: ReadonlyArray<FileRejection>
}

export type AttachmentIntake = ReturnType<typeof attachIntake>

const shortcutLife = 1000

export const attachIntake = (
  node: HTMLElement,
  support: () => AttachmentSupport | undefined,
  attached: (added: Attached) => void,
) => {
  const listening = new AbortController()
  let shortcutUntil = 0
  let asText = false

  node.addEventListener(
    'keydown',
    (event) => {
      if (isPasteAsTextShortcut(event, /mac/iu.test(navigator.platform))) {
        shortcutUntil = event.timeStamp + shortcutLife
      }
    },
    { signal: listening.signal },
  )

  const inlineImages = (transfer: DataTransfer | null) => {
    const limits = support()
    const { files, folders } = splitTransfer(transfer)

    if (limits === undefined) {
      return files.filter(isImageFile)
    }

    const inline = (file: File) => limits.images && isImageFile(file)
    const others = files.filter((file) => !inline(file))

    if (others.length > 0 || folders > 0) {
      attached({
        picked: pickedImages(others),
        rejected: folders > 0 ? ['FolderAttachment'] : [],
      })
    }

    return files.filter(inline)
  }

  const pastesFiles = (transfer: DataTransfer | null, text: string) =>
    text === '' ||
    (!asText && support() !== undefined && namesOnly(text, [...(transfer?.files ?? [])]))

  return {
    dropped: (transfer: DataTransfer | null) => {
      asText = false

      return inlineImages(transfer)
    },
    pasted: (event: ClipboardEvent, text: string) => {
      asText = event.timeStamp <= shortcutUntil

      shortcutUntil = 0

      return pastesFiles(event.clipboardData, text) ? inlineImages(event.clipboardData) : undefined
    },
    folded: (text: string, exceedsLimit: boolean) => {
      const limits = support()

      if (limits === undefined || !becomesAttachment({ text, asText, exceedsLimit })) {
        return 'Inline'
      }

      const file = new File([text], 'pasted-text.txt', { type: 'text/plain' })
      const refused = fileRejection(file, limits.count) !== undefined

      if (refused && !exceedsLimit) {
        return 'Inline'
      }

      attached({ picked: pickedImages([file], true), rejected: [] })

      return refused ? 'Refused' : 'Attached'
    },
    detach: () => listening.abort(),
  }
}

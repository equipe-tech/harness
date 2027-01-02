import type { AttachmentIntake } from './attachment-intake.ts'
import type { ChipNodes } from './chip-field-surface.ts'
import type { ChipText, Edited, TextRange } from './chip-text.ts'

export type FieldFlags = {
  readonly readOnly: boolean
  readonly acceptsFiles: boolean
  readonly historyScope: string | undefined
}

export type FieldCaret = TextRange | null

export type FocusCaret = 'End' | 'Kept'

export type FieldOptions<T, R> = {
  readonly zone: HTMLElement
  readonly same: (first: ChipText<T>, second: ChipText<T>) => boolean
  readonly chips: ChipNodes<T>
  readonly fileEdit: (
    value: ChipText<T>,
    at: TextRange,
    files: ReadonlyArray<File>,
  ) => { edited: Edited<T>; rejected: ReadonlyArray<R> }
  readonly intake: AttachmentIntake
  readonly pasted: (value: ChipText<T>, at: TextRange, text: string) => Edited<T>
  readonly tooLong: R
  readonly copied: (value: ChipText<T>) => string
  readonly renewed: (target: T, acceptsFiles: boolean) => T | undefined
  readonly changed: (value: ChipText<T>, caret: FieldCaret, rejected: ReadonlyArray<R>) => void
  readonly moved: (caret: FieldCaret) => void
}

export type ChipField<T> = {
  readonly receive: (value: ChipText<T>, flags: FieldFlags) => void
  readonly focus: (caret: FocusCaret) => void
  readonly insert: (edit: (value: ChipText<T>, at: TextRange) => Edited<T>) => void
  readonly detach: () => void
}

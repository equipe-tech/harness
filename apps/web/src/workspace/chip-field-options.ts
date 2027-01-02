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
  readonly pasted: (
    value: ChipText<T>,
    at: TextRange,
    text: string,
    clipboard: DataTransfer | null,
  ) => Edited<T>
  readonly tooLong: R
  readonly copied: (value: ChipText<T>, clipboard: DataTransfer | null) => string
  readonly renewed: (target: T, acceptsFiles: boolean) => T | undefined
  readonly changed: (value: ChipText<T>, caret: FieldCaret, rejected: ReadonlyArray<R>) => void
  readonly moved: (caret: FieldCaret) => void
}

export type ChipField<T> = {
  readonly receive: (value: ChipText<T>, flags: FieldFlags) => void
  readonly focus: (caret: FocusCaret) => void
  readonly insert: (
    edit: (value: ChipText<T>, at: TextRange) => Edited<T>,
    focused?: boolean,
  ) => void
  readonly value: () => ChipText<T>
  readonly detach: () => void
}

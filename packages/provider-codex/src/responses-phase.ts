import { Schema } from 'effect'

export const MessagePhase = Schema.Literals([
  'commentary',
  'partial_answer',
  'final_answer',
]).transform(['Commentary', 'PartialAnswer', 'FinalAnswer'])

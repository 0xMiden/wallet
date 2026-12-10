import { isPrivateNoteType } from '../helpers';
import type { NoteType } from '../types';

/**
 * True when the ORDER note of a swap row is private. Absent means public: every order before private orders was
 * public. A value that is not a note type reads as public here, because this answer only selects readers; the
 * request builder reads the type with `isPrivateNoteType` itself and refuses such a value before the submit.
 */
export const isPrivateSwapOrder = (row: { noteType?: NoteType | string }): boolean => {
  try {
    return isPrivateNoteType(row.noteType);
  } catch {
    return false;
  }
};

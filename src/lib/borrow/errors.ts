/** The errors of a loan that time can change. This module is a leaf, so each part of Borrow can import it. */

/** A chain read that gave no answer. The read is done again later. */
export class BorrowReadError extends Error {
  constructor(what: string) {
    super(`borrow: ${what} cannot be read now`);
    this.name = 'BorrowReadError';
  }
}

/** A condition that time changes, for example a price that is bad now. */
export class BorrowWaitError extends Error {
  constructor(message: string) {
    super(`borrow: ${message}`);
    this.name = 'BorrowWaitError';
  }
}

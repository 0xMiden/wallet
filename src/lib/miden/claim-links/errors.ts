/**
 * Typed errors for Bread Links / Red Packets. Explicit `name` properties allow
 * detection across extension / offscreen / native message boundaries.
 */

export class ClaimPacketScriptAssetError extends Error {
  constructor(detail: string) {
    super(`Claim packet note-script asset: ${detail}`);
    this.name = 'ClaimPacketScriptAssetError';
  }
}

export class ClaimPacketScriptMismatchError extends Error {
  constructor(expectedRoot: string, actualRoot: string, scriptName = 'claimPacket') {
    super(`Claim packet ${scriptName} script root mismatch: expected ${expectedRoot}, got ${actualRoot}`);
    this.name = 'ClaimPacketScriptMismatchError';
  }
}

export class ClaimPacketPayloadError extends Error {
  constructor(detail: string) {
    super(`Invalid claim link payload: ${detail}`);
    this.name = 'ClaimPacketPayloadError';
  }
}

export class ClaimPacketSpentError extends Error {
  constructor(detail = 'All slots in this Red Packet have already been claimed') {
    super(detail);
    this.name = 'ClaimPacketSpentError';
  }
}

export class ClaimPacketAlreadyClaimedError extends Error {
  constructor(detail = 'You already claimed a slot from this Red Packet') {
    super(detail);
    this.name = 'ClaimPacketAlreadyClaimedError';
  }
}

export class ClaimPacketExpiredError extends Error {
  constructor(detail = 'This Red Packet expired and was reclaimed by its sender') {
    super(detail);
    this.name = 'ClaimPacketExpiredError';
  }
}

export class ClaimPacketStatusUnavailableError extends Error {
  constructor() {
    super('Red Packet status is unavailable. Try again.');
    this.name = 'ClaimPacketStatusUnavailableError';
  }
}

export class ClaimPacketDelegationForbiddenError extends Error {
  constructor() {
    super('Secret claim transactions must be proven locally; delegated proving is forbidden');
    this.name = 'ClaimPacketDelegationForbiddenError';
  }
}

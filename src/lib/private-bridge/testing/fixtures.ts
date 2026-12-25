// Test fixtures of the private bridge. Production code does not import this file.
import type { PrivateBridgeConfig } from 'lib/remote-config/schema';

import type { PrivateBridgeRecord } from '../record';
import type { ReleaseBody } from '../release';

export const CONFIG: PrivateBridgeConfig = {
  baseUrl: 'https://private-bridge.example.org',
  passthroughId: '0xbd89649957b1359162fe01cbec20b5',
  crowd: [
    { hours: 1, typical: 10, quiet: 4 },
    { hours: 5, typical: 30, quiet: 10 },
    { hours: 24, typical: 60, quiet: 30 }
  ]
};
export const RELEASE_ID = '1d'.repeat(32);
export const RELEASE_AT = 1_800_000_000_000;

export const BODY: ReleaseBody = {
  note: 'aa01',
  burn: 'bb02',
  sponsorship: 'cc03',
  attachments: [
    { commitment: `0x${'11'.repeat(32)}`, felts: ['1', '2', '0', '0'] },
    { commitment: `0x${'22'.repeat(32)}`, felts: ['18446744069414584320', '0', '0', '6'] }
  ],
  releaseAt: RELEASE_AT
};

export const RECORD: PrivateBridgeRecord = {
  version: 1,
  network: 'testnet',
  serviceUrl: CONFIG.baseUrl,
  releaseId: RELEASE_ID,
  body: BODY,
  noteId: `0x${'33'.repeat(32)}`,
  burnNoteId: `0x${'44'.repeat(32)}`,
  amount: '5000000',
  fee: '10000',
  sponsorship: '1000',
  destinationAddress: '0x3b53b7d794090379650819a972da1670b19dde07',
  destinationChainId: 11_155_111,
  status: 'scheduled'
};

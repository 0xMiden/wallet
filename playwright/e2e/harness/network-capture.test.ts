/**
 * @jest-environment node
 *
 * Tests for network-request classification.
 *
 * These pin the behaviour the service-worker wrapper's inline copy of these
 * patterns must also satisfy — it runs as source text inside `evaluate()` and so
 * cannot import them, which makes drift between the two silent by construction.
 * `fetch-instrumentation.test.ts` runs that inline copy itself.
 */

import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyUrl, createReownRpcCounter, isMidenRelated } from './network-capture';

const SERVICE = 'miden.note_transport.v1.NoteTransportService';
const SEND_NOTE = `${SERVICE}/SendNoteWithProof`;
const FETCH_NOTES = `${SERVICE}/FetchNotes`;

describe('classifyUrl — transport', () => {
  it('classifies the deployed transport host', () => {
    expect(classifyUrl(`https://transport.miden.io/${SEND_NOTE}`)).toBe('transport');
  });

  it('classifies localnet transport on 127.0.0.1', () => {
    // The regression this guards: localnet transport is configured as
    // `http://127.0.0.1:57292`, but the pattern named only `localhost:57292`, so
    // every localnet transport request was classified `other` and dropped.
    expect(classifyUrl(`http://127.0.0.1:57292/${SEND_NOTE}`)).toBe('transport');
    expect(isMidenRelated(`http://127.0.0.1:57292/${SEND_NOTE}`)).toBe(true);
  });

  it('classifies transport on an arbitrary host and port', () => {
    // `MIDEN_NOTE_TRANSPORT_URL` is a build-time override, so the endpoint can be
    // anything — a recorder, a proxy, a colleague's box. The service path is what
    // makes that work; a host list never could.
    expect(classifyUrl(`http://127.0.0.1:57392/${SEND_NOTE}`)).toBe('transport');
    expect(classifyUrl(`https://transport.staging.example.com/${SEND_NOTE}`)).toBe('transport');
  });

  it('classifies every transport RPC, not just the push', () => {
    expect(classifyUrl(`http://127.0.0.1:9999/${FETCH_NOTES}`)).toBe('transport');
  });

  it('classifies the transport path as transport even on an rpc host', () => {
    // A node can serve the transport beside its RPC service (`miden.node.v1.NodeService`)
    // on one host; the path must win, or the push decode (gated on `transport`) never runs.
    expect(classifyUrl(`http://localhost:57291/${SEND_NOTE}`)).toBe('transport');
    expect(classifyUrl(`https://rpc.testnet.miden.io/${SEND_NOTE}`)).toBe('transport');
    expect(classifyUrl(`https://rpc.testnet.miden.io/${FETCH_NOTES}`)).toBe('transport');
    expect(classifyUrl('https://rpc.testnet.miden.io/rpc.Api/SubmitProvenTransaction')).toBe('rpc');
  });

  it.each([
    ["the pre-0.17 node's service", 'http://127.0.0.1:9999/note_transport.Api/SendNote', 'other'],
    [
      'the retired standalone service',
      'http://127.0.0.1:9999/miden_note_transport.MidenNoteTransport/FetchNotes',
      'other'
    ],
    ["the pre-0.17 node's service on an rpc host", 'https://rpc.testnet.miden.io/note_transport.Api/SendNote', 'rpc'],
    ['a dotted prefix on the service', `http://127.0.0.1:9999/x.${SEND_NOTE}`, 'other']
  ])('no longer singles out %s', (_, url, expected) => {
    // SDK 0.17 speaks only `miden.note_transport.v1.NoteTransportService`, so the old
    // names are ordinary paths now, classified by host like any other.
    expect(classifyUrl(url)).toBe(expected);
  });
});

describe('classifyUrl — other categories keep working', () => {
  it.each([
    ['https://rpc.testnet.miden.io/rpc.Api/SyncState', 'rpc'],
    ['https://rpc.devnet.miden.io/rpc.Api/SyncState', 'rpc'],
    ['http://localhost:57291/rpc.Api/SyncState', 'rpc'],
    ['http://127.0.0.1:57291/rpc.Api/SyncState', 'rpc'],
    ['https://tx-prover.testnet.miden.io/prove', 'prover'],
    ['https://tx-prover.devnet.miden.io/prove', 'prover'],
    ['https://rpc.mainnet.miden.io/miden.node.v1.NodeService/GetAccount', 'rpc'],
    ['https://tx-prover.mainnet.miden.io/miden.remote_prover.v1.ProverService/Prove', 'prover'],
    ['https://transport.mainnet.miden.io/', 'transport'],
    ['https://transport.miden.io/', 'transport'],
    ['https://transport.devnet.miden.io/', 'transport'],
    ['http://localhost:57292/', 'transport'],
    ['http://127.0.0.1:57292/', 'transport'],
    ['http://localhost:50052/prove', 'prover'],
    ['http://127.0.0.1:50052/prove', 'prover']
  ])('classifies %s as %s', (url, expected) => {
    expect(classifyUrl(url)).toBe(expected);
  });
});

describe('classifyUrl — non-Miden traffic is still excluded', () => {
  it.each([
    'https://example.com/anything',
    'https://guardian-testnet.kodax.com/api/sign',
    'chrome-extension://abcdef/background.js'
  ])('leaves %s as other', url => {
    expect(classifyUrl(url)).toBe('other');
    expect(isMidenRelated(url)).toBe(false);
  });
});

it('writes only aggregate Reown RPC attempts across context relaunches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reown-rpc-counts-'));
  try {
    const file = join(dir, 'reown-rpc-counts-A.json');
    const attach = createReownRpcCounter(file);
    const first = new EventEmitter();
    const next = new EventEmitter();
    const other = new EventEmitter();
    attach(first);
    createReownRpcCounter(join(dir, 'reown-rpc-counts-B.json'))(other);

    const origin = 'https://rpc.walletconnect.org';
    const rpc = `${origin}/v1?chainId=eip155:1&projectId=example-key`;
    for (const [method, url] of [
      ['POST', rpc],
      ['POST', rpc],
      ['POST', `${origin}/v1?chainId=eip155%3A84532&projectId=example-key`],
      ['OPTIONS', rpc],
      ['GET', rpc],
      ['POST', `${origin}/health?chainId=eip155:1`],
      ['POST', `${origin}/v1/?chainId=eip155:1`],
      ['POST', `${origin}:8443/v1?chainId=eip155:1`],
      ['POST', 'http://rpc.walletconnect.org/v1?chainId=eip155:1'],
      ['POST', 'https://rpc.walletconnect.org.example.test/v1?chainId=eip155:1'],
      ['POST', `${origin}/v1?chainId=solana:1`],
      ['POST', `${origin}/v1?chainId=eip155:0`],
      ['POST', `${origin}/v1?chainId=eip155:1%0A`],
      ['POST', `${origin}/v1?chainId=eip155:1&chainId=eip155:2`],
      ['POST', `${origin}/v1?projectId=example-key`],
      ['POST', 'invalid URL']
    ]) {
      const request = { method: () => method, url: () => url, postData: () => 'example-rpc-body' };
      first.emit('request', request);
      first.emit('requestfinished', request);
      first.emit('requestfailed', request);
    }
    first.emit('close');
    const readCounts = (path: string): unknown =>
      existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
    expect(readCounts(file)).toEqual({ total: 3, byChain: { '1': 2, '84532': 1 } });

    attach(next);
    next.emit('request', { method: () => 'POST', url: () => rpc });
    next.emit('close');
    other.emit('close');
    expect(readCounts(file)).toEqual({ total: 4, byChain: { '1': 3, '84532': 1 } });
    expect(readCounts(join(dir, 'reown-rpc-counts-B.json'))).toEqual({ total: 0, byChain: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('counts one WalletConnect POST when URL.parse is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reown-rpc-counts-'));
  const parseDescriptor = Object.getOwnPropertyDescriptor(URL, 'parse');
  try {
    Object.defineProperty(URL, 'parse', { configurable: true, value: undefined });
    const file = join(dir, 'reown-rpc-counts-A.json');
    const context = new EventEmitter();
    createReownRpcCounter(file)(context);

    expect(() => {
      context.emit('request', { method: () => 'POST', url: () => 'invalid URL' });
      context.emit('request', {
        method: () => 'POST',
        url: () => 'https://rpc.walletconnect.org/v1?chainId=eip155:1&projectId=example-key'
      });
    }).not.toThrow();
    context.emit('close');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ total: 1, byChain: { '1': 1 } });
  } finally {
    if (parseDescriptor) Object.defineProperty(URL, 'parse', parseDescriptor);
    else Reflect.deleteProperty(URL, 'parse');
    rmSync(dir, { recursive: true, force: true });
  }
});

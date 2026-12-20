import * as jsFallback from './jsFallback';

const mockEcdsaWithRNG = jest.fn();
const mockDeserialize = jest.fn();
const mockFalconWithRNG = jest.fn();
const mockWordFromHex = jest.fn();
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  AuthSecretKey: {
    ecdsaWithRNG: (seed: Uint8Array) => mockEcdsaWithRNG(seed),
    deserialize: (bytes: Uint8Array) => mockDeserialize(bytes),
    rpoFalconWithRNG: (seed: Uint8Array) => mockFalconWithRNG(seed)
  },
  Word: {
    fromHex: (hex: string) => mockWordFromHex(hex)
  }
}));

beforeEach(() => {
  jest.clearAllMocks();
});

describe('secure-hot-key jsFallback', () => {
  it('generates an ECDSA hot key and returns ciphertext, public key, and commitment hex', async () => {
    const randomSpy = jest.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
      (array as Uint8Array).fill(0x7a);
      return array;
    });
    const commitment = { toHex: () => '0xcommitment', free: jest.fn() };
    const publicKey = {
      serialize: jest.fn(() => new Uint8Array([0x01, 0x02, ...new Array(32).fill(0xab)])),
      toCommitment: jest.fn(() => commitment),
      free: jest.fn()
    };
    const sk = {
      serialize: jest.fn(() => new Uint8Array([0x01, ...new Array(32).fill(0xcd)])),
      publicKey: jest.fn(() => publicKey),
      free: jest.fn()
    };
    mockEcdsaWithRNG.mockReturnValue(sk);

    try {
      const generated = await jsFallback.generateHotKey();

      expect(mockEcdsaWithRNG).toHaveBeenCalledWith(new Uint8Array(32).fill(0x7a));
      expect(generated).toEqual({
        ciphertext: `01${'cd'.repeat(32)}`,
        publicKeyHex: `02${'ab'.repeat(32)}`,
        commitmentHex: '0xcommitment'
      });
      expect(sk.publicKey).toHaveBeenCalledTimes(1);
      expect(publicKey.toCommitment).toHaveBeenCalledTimes(1);
      expect(sk.free).toHaveBeenCalledTimes(1);
      expect(publicKey.free).toHaveBeenCalledTimes(1);
      expect(commitment.free).toHaveBeenCalledTimes(1);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('generates a Falcon hot key for an explicit Falcon request', async () => {
    const publicKey = {
      serialize: jest.fn(() => new Uint8Array([2, ...new Array(897).fill(0xab)])),
      toCommitment: jest.fn(() => ({ toHex: () => '0xfalcon-commitment' }))
    };
    mockFalconWithRNG.mockReturnValue({
      serialize: jest.fn(() => new Uint8Array([2, ...new Array(1281).fill(0xcd)])),
      publicKey: jest.fn(() => publicKey)
    });
    mockEcdsaWithRNG.mockReturnValue({
      serialize: jest.fn(() => new Uint8Array([1, ...new Array(32).fill(0xef)])),
      publicKey: jest.fn(() => publicKey)
    });

    const generated = await Reflect.apply(jsFallback.generateHotKey, undefined, ['falcon']);

    expect(generated.ciphertext).toBe(`02${'cd'.repeat(1281)}`);
    expect(generated.publicKeyHex).toBe('ab'.repeat(897));
    expect(mockFalconWithRNG).toHaveBeenCalledTimes(1);
    expect(mockEcdsaWithRNG).not.toHaveBeenCalled();
  });

  it('restores and retains the Falcon secret with its serialized SDK tag', async () => {
    const rawSecret = 'cd'.repeat(1281);
    const rawBytes = new Uint8Array([2, ...new Array(1281).fill(0xcd)]);
    const publicKey = {
      serialize: () => new Uint8Array([2, ...new Array(897).fill(0xab)]),
      toCommitment: () => ({ toHex: () => '0xfalcon-commitment' })
    };
    mockDeserialize.mockReturnValue({ serialize: () => rawBytes, publicKey: () => publicKey });
    const restore: (secret: string, scheme: 'falcon') => Promise<jsFallback.GeneratedHotKey> =
      Reflect.get(jsFallback, 'importHotKey') ?? ((_secret, scheme) => jsFallback.generateHotKey(scheme));

    const restored = await restore(rawSecret, 'falcon');

    expect(mockDeserialize).toHaveBeenCalledWith(rawBytes);
    expect(restored.ciphertext).toBe(`02${rawSecret}`);
  });

  it('signs a word using a serialized AuthSecretKey ciphertext and frees WASM handles on success/ordinary errors, skipping free on traps', async () => {
    const word = { tag: 'word', free: jest.fn() };
    const signature = {
      serialize: jest.fn(() => new Uint8Array([0x01, 0x11, 0x22, 0x33])),
      free: jest.fn()
    };
    const sk = {
      sign: jest.fn(() => signature),
      free: jest.fn()
    };
    mockDeserialize.mockReturnValue(sk);
    mockWordFromHex.mockReturnValue(word);

    const signatureHex = await jsFallback.signHotDigest('0a0b0c', '0xword');

    expect(mockDeserialize).toHaveBeenCalledWith(new Uint8Array([0x0a, 0x0b, 0x0c]));
    expect(mockWordFromHex).toHaveBeenCalledWith('0xword');
    expect(sk.sign).toHaveBeenCalledWith(word);
    expect(signatureHex).toBe('0x112233');
    expect(sk.free).toHaveBeenCalledTimes(1);
    expect(word.free).toHaveBeenCalledTimes(1);
    expect(signature.free).toHaveBeenCalledTimes(1);

    const skTrap = {
      sign: jest.fn(() => {
        throw new WebAssembly.RuntimeError('trap');
      }),
      free: jest.fn()
    };
    const wordTrap = { tag: 'word', free: jest.fn() };
    mockDeserialize.mockReturnValueOnce(skTrap);
    mockWordFromHex.mockReturnValueOnce(wordTrap);
    await expect(jsFallback.signHotDigest('0a0b0c', '0xword')).rejects.toThrow(WebAssembly.RuntimeError);
    expect(skTrap.free).not.toHaveBeenCalled();
    expect(wordTrap.free).not.toHaveBeenCalled();

    const skErr = {
      sign: jest.fn(() => {
        throw new Error('ordinary');
      }),
      free: jest.fn()
    };
    const wordErr = { tag: 'word', free: jest.fn() };
    mockDeserialize.mockReturnValueOnce(skErr);
    mockWordFromHex.mockReturnValueOnce(wordErr);
    await expect(jsFallback.signHotDigest('0a0b0c', '0xword')).rejects.toThrow('ordinary');
    expect(skErr.free).toHaveBeenCalledTimes(1);
    expect(wordErr.free).toHaveBeenCalledTimes(1);
  });

  it('deleteHotKey is a no-op for the JS fallback', async () => {
    await expect(jsFallback.deleteHotKey('serialized-key')).resolves.toBeUndefined();
  });

  it('reveals the raw secret key bytes without the serialized scheme prefix', async () => {
    const sk = {
      serialize: jest.fn(() => new Uint8Array([0x01, ...new Array(32).fill(0xef)])),
      free: jest.fn()
    };
    mockDeserialize.mockReturnValue(sk);

    const secret = await jsFallback.revealHotKey('010203');

    expect(mockDeserialize).toHaveBeenCalledWith(new Uint8Array([0x01, 0x02, 0x03]));
    expect(secret).toBe('ef'.repeat(32));
    expect(sk.free).toHaveBeenCalledTimes(1);
  });
});

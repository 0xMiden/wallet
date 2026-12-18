import { isWasmTrap, readWasmHandle } from './wasm-handle';

describe('wasm-handle', () => {
  it('detects WebAssembly.RuntimeError traps', () => {
    expect(isWasmTrap(new WebAssembly.RuntimeError('unreachable'))).toBe(true);
    expect(isWasmTrap(new Error('plain error'))).toBe(false);
  });

  it('reads and frees handles that define free, and tolerates handles without free', () => {
    const free = jest.fn();
    expect(readWasmHandle({ value: 1, free }, h => h.value + 1)).toBe(2);
    expect(free).toHaveBeenCalledTimes(1);

    const handleWithoutFree: { value: number; free?: () => void } = { value: 42 };
    expect(readWasmHandle(handleWithoutFree, h => h.value)).toBe(42);
  });

  it('frees on non-trap errors but skips free on WebAssembly.RuntimeError traps', () => {
    const nonTrapFree = jest.fn();
    expect(() =>
      readWasmHandle({ free: nonTrapFree }, () => {
        throw new Error('decode failed');
      })
    ).toThrow('decode failed');
    expect(nonTrapFree).toHaveBeenCalledTimes(1);

    const trapFree = jest.fn();
    expect(() =>
      readWasmHandle({ free: trapFree }, () => {
        throw new WebAssembly.RuntimeError('unreachable');
      })
    ).toThrow(WebAssembly.RuntimeError);
    expect(trapFree).not.toHaveBeenCalled();

    expect(() =>
      readWasmHandle({}, () => {
        throw new Error('decode failed without free');
      })
    ).toThrow('decode failed without free');
  });
});

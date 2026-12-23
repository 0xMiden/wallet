// The output of a check: one line for each step, and the exit code.

/** Exit code of a check that is correct so far, but must continue later with `--resume`. */
export const EXIT_RESUME = 75;

const clock = () => new Date().toISOString().slice(11, 19);

/** @param {number} ms */
export const seconds = ms => `${(ms / 1_000).toFixed(1)} s`;

/** Makes the report of one check. */
export function makeReport() {
  const failures = [];
  let passed = 0;
  return {
    /** @param {...unknown} parts */
    info: (...parts) => console.log(clock(), '    ', ...parts),
    /**
     * Records one fact. A false fact does not stop the check.
     * @param {string} name
     * @param {boolean} ok
     * @param {unknown} [detail]
     */
    check(name, ok, detail = '') {
      console.log(clock(), ok ? 'ok  ' : 'FAIL', name, detail);
      if (ok) passed += 1;
      else failures.push(name);
      return ok;
    },
    /** Prints the result and sets the exit code. */
    finish() {
      console.log(clock(), failures.length === 0 ? 'PASS' : 'FAIL', `${passed} passed, ${failures.length} failed`);
      for (const name of failures) console.log('          failed:', name);
      process.exitCode = failures.length === 0 ? 0 : 1;
      return failures.length === 0;
    }
  };
}

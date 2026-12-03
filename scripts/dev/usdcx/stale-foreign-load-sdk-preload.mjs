import { registerHooks } from 'node:module';

const standIn = new URL('./stale-foreign-load-sdk-stand-in.mjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@miden-sdk/miden-sdk') return { url: standIn, shortCircuit: true };
    return nextResolve(specifier, context);
  }
});

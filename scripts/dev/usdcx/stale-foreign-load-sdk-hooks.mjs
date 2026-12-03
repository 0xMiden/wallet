export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@miden-sdk/miden-sdk') {
    return { url: new URL('./stale-foreign-load-sdk-stand-in.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

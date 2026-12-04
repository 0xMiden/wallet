import { FC } from 'react';

import useSWR, { mutate } from 'swr';

import { onInited } from 'lib/i18n';

const I18N_KEY = 'i18n';

export function preloadI18N() {
  return mutate(I18N_KEY, awaitI18n(), { revalidate: false });
}

const AwaitI18N: FC = () => {
  useSWR(I18N_KEY, awaitI18n, {
    suspense: true,
    shouldRetryOnError: false,
    revalidateIfStale: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false
  });

  return null;
};

export default AwaitI18N;

async function awaitI18n() {
  try {
    await Promise.race([new Promise(r => onInited(() => r(null))), new Promise(r => setTimeout(r, 3_000))]);
  } catch (err: any) {
    console.error(err);
  }
  return null;
}

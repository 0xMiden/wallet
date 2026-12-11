import { preloadStorage, putToStorage } from 'lib/miden/front/storage';
import { MidenSharedStorageKey } from 'lib/miden/types';

export function makePredictionsScreenBrowserMock() {
  const mock = jest.requireActual<typeof import('../../../../__mocks__/webextension-polyfill')>(
    '../../../../__mocks__/webextension-polyfill'
  ).default;
  const storage = { ...mock.storage, onChanged: { addListener: jest.fn(), removeListener: jest.fn() } };
  const browser = { ...mock, storage };
  return { ...browser, __esModule: true, default: browser };
}

export async function seedPredictionsBalancePrivacy(hidden = false): Promise<void> {
  const key = MidenSharedStorageKey.HideBalances;
  await putToStorage(key, hidden);
  await preloadStorage([key]);
}

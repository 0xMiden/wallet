export function makePredictionsScreenBrowserMock() {
  const mock = jest.requireActual<typeof import('../../__mocks__/webextension-polyfill')>(
    '../../__mocks__/webextension-polyfill'
  ).default;
  const storage = { ...mock.storage, onChanged: { addListener: jest.fn(), removeListener: jest.fn() } };
  const browser = { ...mock, storage };
  return { ...browser, __esModule: true, default: browser };
}

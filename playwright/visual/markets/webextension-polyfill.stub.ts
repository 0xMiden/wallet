const noopListener = () => undefined;
const storageArea = {
  get: async () => ({}),
  set: async () => undefined,
  remove: async () => undefined,
  clear: async () => undefined
};
const browser = {
  runtime: {
    id: 'fixture',
    getURL: (p: string) => p,
    sendMessage: async () => undefined,
    onMessage: { addListener: noopListener, removeListener: noopListener }
  },
  storage: {
    local: storageArea,
    session: storageArea,
    onChanged: { addListener: noopListener, removeListener: noopListener }
  },
  i18n: {
    getMessage: (k: string) => k
  },
  tabs: {
    query: async () => [],
    create: async () => ({})
  }
};
export const runtime = browser.runtime;
export const storage = browser.storage;
export const i18n = browser.i18n;
export const tabs = browser.tabs;
export default browser;

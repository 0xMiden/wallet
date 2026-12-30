const mockHide = jest.fn(() => Promise.resolve());
const mockEntrance = jest.fn();
jest.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: mockHide } }));
jest.mock('lib/animation', () => ({ playPasscodeEntrance: (...args: unknown[]) => mockEntrance(...args) }));

type LoadScreen = typeof import('./load-screen');

let loadScreen: LoadScreen;
let root: HTMLElement;

const splash = () => document.getElementById('miden-splash');
const settle = async () => {
  for (let i = 0; i < 5; i++) await jest.advanceTimersByTimeAsync(20);
};
const show = (html: string) => {
  root.innerHTML = html;
};

beforeEach(async () => {
  jest.useFakeTimers();
  jest.resetModules();
  mockHide.mockClear();
  mockEntrance.mockReset().mockReturnValue(true);
  window.matchMedia = jest.fn().mockReturnValue({ matches: false });
  document.body.innerHTML = '<div id="miden-splash"><img /></div><div id="root"></div>';
  root = document.getElementById('root') ?? document.body;
  loadScreen = await import('./load-screen');
});

afterEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '';
});

it('stays up over an empty root and over a loading state, and goes with the first screen', async () => {
  loadScreen.watchLoadScreen(root);
  await settle();
  expect(splash()).not.toBeNull();

  show('<div data-app-loading=""></div>');
  await settle();
  expect(splash()).not.toBeNull();

  show('<main>Home</main>');
  await settle();
  expect(mockHide).toHaveBeenCalledWith({ fadeOutDuration: 0 });
  expect(splash()).toBeNull();
});

it('gives way to the spinner when loading runs long', async () => {
  show('<div data-app-loading=""></div>');
  loadScreen.watchLoadScreen(root);
  await jest.advanceTimersByTimeAsync(4100);
  await settle();
  expect(splash()).toBeNull();
});

it('stays up behind a Face ID prompt however long it takes', async () => {
  show('<div data-app-loading="unlock"></div>');
  loadScreen.watchLoadScreen(root);
  await jest.advanceTimersByTimeAsync(20_000);
  expect(splash()).not.toBeNull();

  show('<main>Home</main>');
  await settle();
  expect(splash()).toBeNull();
});

it('leaves the load screen to the passcode screen once that claims it', async () => {
  Object.defineProperty(splash(), 'animate', { value: jest.fn(() => ({})) });
  const passcode = document.createElement('div');
  loadScreen.watchLoadScreen(root);
  show('<main>Passcode</main>');
  loadScreen.claimLoadScreen(passcode);
  await settle();

  expect(mockEntrance).toHaveBeenCalledTimes(1);
  expect(mockEntrance).toHaveBeenCalledWith(passcode, splash(), splash()?.querySelector('img'));
  expect(splash()).not.toBeNull();
});

it('only fades under reduced motion', async () => {
  window.matchMedia = jest.fn().mockReturnValue({ matches: true });
  loadScreen.claimLoadScreen(document.createElement('div'));
  await settle();
  expect(mockEntrance).not.toHaveBeenCalled();
  expect(splash()).toBeNull();
});

it('does nothing where the page has no load screen', async () => {
  splash()?.remove();
  loadScreen.watchLoadScreen(root);
  loadScreen.claimLoadScreen(document.createElement('div'));
  await settle();
  expect(mockHide).not.toHaveBeenCalled();
});

it('ignores claimLoadScreen after fadeAway has already started', async () => {
  loadScreen.watchLoadScreen(root);
  show('<main>Home</main>');
  loadScreen.claimLoadScreen(document.createElement('div'));
  await settle();
  expect(mockHide).toHaveBeenCalledTimes(1);
  expect(mockEntrance).not.toHaveBeenCalled();
  expect(splash()).toBeNull();
});

/**
 * @jest-environment jsdom
 */
import { createLocationState, go, goBack, navigate, HistoryAction, resetHistoryPosition, Router } from './index';

const nextPop = () =>
  new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));

describe('woozie index', () => {
  describe('navigate', () => {
    beforeEach(() => {
      // Reset to known state
      window.history.replaceState(null, '', '/');
    });

    it('navigates to string path', () => {
      navigate('/new-page');
      // URL should be updated
      expect(window.location.hash).toContain('new-page');
    });

    it('navigates with Push action', () => {
      const initialLength = window.history.length;
      navigate('/pushed-page', HistoryAction.Push);
      expect(window.history.length).toBeGreaterThanOrEqual(initialLength);
    });

    it('keeps a source on its push only, outside persisted history state', () => {
      const state = { marker: 'existing-state' };
      navigate({ pathname: '/send', state }, HistoryAction.Push, 'home_actions');
      expect(createLocationState().navigationSource).toBe('home_actions');
      expect(window.history.state).toEqual(state);

      window.history.pushState(null, '', '#/me');
      expect(createLocationState().navigationSource).toBeUndefined();

      navigate('/', HistoryAction.Push, 'bottom_nav');
      navigate('/me', HistoryAction.Replace, 'home_actions');
      expect(createLocationState().navigationSource).toBeUndefined();

      navigate('/', HistoryAction.Push, 'bottom_nav');
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(createLocationState().navigationSource).toBeUndefined();
    });

    it('navigates with Replace action', () => {
      navigate('/first', HistoryAction.Push);
      const lengthAfterPush = window.history.length;

      navigate('/replaced', HistoryAction.Replace);
      expect(window.history.length).toBe(lengthAfterPush);
    });

    it('navigates with location updates object', () => {
      navigate({ pathname: '/object-path', search: '?query=1' });
      expect(window.location.hash).toContain('object-path');
    });

    it('navigates with function modifier', () => {
      navigate(() => ({ pathname: '/function-path' }));
      expect(window.location.hash).toContain('function-path');
    });

    it('uses Replace when navigating to same URL', () => {
      navigate('/same-url', HistoryAction.Push);
      const lengthAfterFirst = window.history.length;

      // Navigate to same URL without explicit action
      navigate('/same-url');
      // Should use replace, so length stays the same
      expect(window.history.length).toBe(lengthAfterFirst);
    });

    it('uses Push when navigating to different URL', () => {
      navigate('/first-url', HistoryAction.Push);
      const lengthAfterFirst = window.history.length;

      navigate('/second-url');
      expect(window.history.length).toBeGreaterThanOrEqual(lengthAfterFirst);
    });
  });

  describe('edge-swipe navigation source', () => {
    beforeEach(() => {
      resetHistoryPosition();
      navigate('/', HistoryAction.Replace);
    });

    it('tags the resolved pop once without persisting the source in history state', async () => {
      const state = { marker: 'existing-state' };
      navigate({ pathname: '/', state }, HistoryAction.Replace);
      navigate('/history-details/fixture', HistoryAction.Push);

      const pop = nextPop();
      goBack('edge_swipe');
      expect(createLocationState().navigationSource).toBeUndefined();
      await pop;

      expect(createLocationState()).toMatchObject({
        pathname: '/',
        trigger: HistoryAction.Pop,
        navigationSource: 'edge_swipe'
      });
      expect(window.history.state).toEqual(state);

      navigate('/history-details/fixture', HistoryAction.Push);
      const ordinaryPop = nextPop();
      goBack();
      await ordinaryPop;
      expect(createLocationState().navigationSource).toBeUndefined();
    });

    it('tags a fallback replace only if the URL actually changes', () => {
      navigate('/history-details/fixture', HistoryAction.Replace);
      navigate('/', HistoryAction.Replace, 'edge_swipe');
      expect(createLocationState()).toMatchObject({
        pathname: '/',
        trigger: HistoryAction.Replace,
        navigationSource: 'edge_swipe'
      });
      navigate('/', HistoryAction.Replace, 'edge_swipe');
      expect(createLocationState().navigationSource).toBeUndefined();
    });

    it.each(['replace', 'ordinary traversal', 'mismatched pop', 'expiry'])(
      'does not reuse a pending label after %s',
      async interruption => {
        navigate('/history-details/fixture', HistoryAction.Push);
        jest.useFakeTimers();
        const withheldGo = jest.spyOn(window.history, 'go').mockImplementation(() => undefined);
        try {
          goBack('edge_swipe');
          if (interruption === 'replace') navigate('/different-page', HistoryAction.Replace);
          if (interruption === 'ordinary traversal') go(-1);
          if (interruption === 'mismatched pop') window.dispatchEvent(new PopStateEvent('popstate'));
          if (interruption === 'expiry') jest.advanceTimersByTime(1000);
        } finally {
          withheldGo.mockRestore();
          jest.useRealTimers();
        }

        const pop = nextPop();
        window.history.go(-1);
        await pop;
        expect(createLocationState()).toMatchObject({ pathname: '/', trigger: HistoryAction.Pop });
        expect(createLocationState().navigationSource).toBeUndefined();
      }
    );
  });

  describe('exports', () => {
    it('exports Router module', () => {
      expect(Router).toBeDefined();
      expect(Router.createMap).toBeDefined();
      expect(Router.resolve).toBeDefined();
      expect(Router.SKIP).toBeDefined();
    });

    it('exports HistoryAction enum', () => {
      expect(HistoryAction).toBeDefined();
      expect(HistoryAction.Push).toBe('pushstate');
      expect(HistoryAction.Replace).toBe('replacestate');
      expect(HistoryAction.Pop).toBe('popstate');
    });
  });
});

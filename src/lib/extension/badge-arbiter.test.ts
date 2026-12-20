const mockIsBurnerShieldEnabled = jest.fn(() => true);
jest.mock('lib/remote-config/values', () => ({
  isBurnerShieldEnabled: () => mockIsBurnerShieldEnabled()
}));

import { BadgeArbiter } from './badge-arbiter';

describe('BadgeArbiter', () => {
  const mockSetText = jest.fn();
  const mockSetBg = jest.fn();
  const mockSetTextColor = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsBurnerShieldEnabled.mockReturnValue(true);
    (globalThis as any).chrome = {
      action: {
        setBadgeText: mockSetText,
        setBadgeBackgroundColor: mockSetBg,
        setBadgeTextColor: mockSetTextColor
      }
    };
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('gives urgent/unread alerts precedence and restores Public Zone indicator once cleared', () => {
    const arbiter = new BadgeArbiter();
    arbiter.setTabZone(42, 'public', true);
    expect(mockSetText).toHaveBeenCalledWith({ text: '●' });
    expect(mockSetBg).toHaveBeenCalledWith({ color: '#4F46E5' });

    mockSetText.mockClear();
    mockSetBg.mockClear();
    arbiter.updateAlerts(3, true);
    expect(mockSetText).toHaveBeenCalledWith({ text: '3' });
    expect(mockSetBg).toHaveBeenCalledWith({ color: '#DC2626' });

    mockSetText.mockClear();
    mockSetBg.mockClear();
    arbiter.updateAlerts(0, false);
    expect(mockSetText).toHaveBeenCalledWith({ text: '●' });
    expect(mockSetBg).toHaveBeenCalledWith({ color: '#4F46E5' });
  });

  it('clears badge when switching from Public Zone tab to Private Zone tab', () => {
    const arbiter = new BadgeArbiter();
    arbiter.setTabZone(10, 'public', true);
    arbiter.setTabZone(11, 'private', true);
    expect(mockSetText).toHaveBeenLastCalledWith({ text: '' });
    expect(mockSetText.mock.calls.every(([arg]) => !('tabId' in arg))).toBe(true);
    expect(arbiter.getActiveZone()).toBe('private');

    arbiter.setActiveTab(10);
    expect(mockSetText).toHaveBeenLastCalledWith({ text: '●' });
    expect(arbiter.getActiveZone()).toBe('public');

    arbiter.removeTab(10);
    expect(mockSetText).toHaveBeenLastCalledWith({ text: '' });
    expect(arbiter.getActiveZone()).toBe('private');
  });

  it('prevents per-tab overrides from shadowing global alerts or leaving stale dots after zone change', () => {
    const perTabText = new Map<number, string>();
    let globalText = '';
    const perTabBg = new Map<number, string>();
    let globalBg = '';

    (globalThis as any).chrome = {
      action: {
        setBadgeText: jest.fn((details: { text: string; tabId?: number }) => {
          if (details.tabId !== undefined) perTabText.set(details.tabId, details.text);
          else globalText = details.text;
        }),
        setBadgeBackgroundColor: jest.fn((details: { color: string; tabId?: number }) => {
          if (details.tabId !== undefined) perTabBg.set(details.tabId, details.color);
          else globalBg = details.color;
        }),
        setBadgeTextColor: mockSetTextColor
      }
    };

    const effectiveText = (tabId: number) => (perTabText.has(tabId) ? perTabText.get(tabId)! : globalText);
    const effectiveBg = (tabId: number) => (perTabBg.has(tabId) ? perTabBg.get(tabId)! : globalBg);

    const arbiter = new BadgeArbiter();
    arbiter.setTabZone(10, 'public', true);
    expect(effectiveText(10)).toBe('●');

    arbiter.updateAlerts(3, true);
    expect(effectiveText(10)).toBe('3');
    expect(effectiveBg(10)).toBe('#DC2626');
    expect(effectiveText(99)).toBe('3');

    arbiter.setTabZone(10, 'private', false);
    arbiter.updateAlerts(0, false);
    expect(effectiveText(10)).toBe('');
  });

  it('never renders a Shield Public Zone indicator when features.burnerShield is disabled while preserving alerts', () => {
    mockIsBurnerShieldEnabled.mockReturnValue(false);
    const arbiter = new BadgeArbiter();
    arbiter.setTabZone(42, 'public', true);
    expect(mockSetText).not.toHaveBeenCalled();
    expect(mockSetBg).not.toHaveBeenCalled();
    expect(arbiter.getActiveZone()).toBe('private');

    arbiter.updateAlerts(2, true);
    expect(mockSetText).toHaveBeenCalledWith({ text: '2' });
    expect(mockSetBg).toHaveBeenCalledWith({ color: '#DC2626' });

    mockSetText.mockClear();
    mockSetBg.mockClear();
    arbiter.updateAlerts(0, false);
    expect(mockSetText).toHaveBeenCalledWith({ text: '' });
    expect(mockSetBg).not.toHaveBeenCalledWith({ color: '#4F46E5' });
  });

  it('stops drawing a previously recorded Public Zone badge if the flag flips to false', () => {
    const arbiter = new BadgeArbiter();
    arbiter.setTabZone(42, 'public', true);
    expect(mockSetBg).toHaveBeenCalledWith({ color: '#4F46E5' });

    mockSetText.mockClear();
    mockSetBg.mockClear();
    mockIsBurnerShieldEnabled.mockReturnValue(false);
    arbiter.updateAlerts(0, false);
    expect(mockSetText).toHaveBeenCalledWith({ text: '' });
    expect(mockSetBg).not.toHaveBeenCalledWith({ color: '#4F46E5' });
  });
});

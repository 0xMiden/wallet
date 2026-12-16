import { BadgeArbiter } from './badge-arbiter';

describe('BadgeArbiter', () => {
  const mockSetText = jest.fn();
  const mockSetBg = jest.fn();
  const mockSetTextColor = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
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
    expect(mockSetText).toHaveBeenLastCalledWith({ tabId: 11, text: '' });
    expect(arbiter.getActiveZone()).toBe('private');

    arbiter.setActiveTab(10);
    expect(mockSetText).toHaveBeenLastCalledWith({ text: '●' });
    expect(arbiter.getActiveZone()).toBe('public');

    arbiter.removeTab(10);
    expect(arbiter.getActiveZone()).toBe('private');
  });
});

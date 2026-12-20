import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import { useSlideOnReflow } from 'components/flow/useSlideOnReflow';
import { WorkbenchLayout } from 'components/flow/WorkbenchLayout';

import { SubPageHeaderProvider, SubPageLayout, SubPageSection } from './SubPageLayout';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('components/flow/useSlideOnReflow', () => ({ useSlideOnReflow: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('app/icons/v2', () => ({
  IconName: { ChevronLeft: 'chevron-left', Close: 'close' },
  Icon: ({ name }: { name: string }) => <svg data-name={name} />
}));

const body = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-slot="body"]')!;
const footer = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-slot="footer"]');

const CommandBack = ({ children }: { children: React.ReactNode }) => {
  const back = useCommandFlowBack()?.activeBack;
  return (
    <WorkbenchLayout title="Earn" onBack={back} onMinimize={() => undefined}>
      {children}
    </WorkbenchLayout>
  );
};

describe('SubPageLayout', () => {
  it('routes the one visible Command header Back to the active Earn review and clears it on unmount', () => {
    const reviewBack = jest.fn();
    const { rerender } = render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandBack>
            <SubPageLayout title="Review withdrawal" onBack={reviewBack}>
              Review
            </SubPageLayout>
          </CommandBack>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(reviewBack).toHaveBeenCalledTimes(1);
    rerender(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandBack>
            <SubPageLayout title="Other screen">Other</SubPageLayout>
          </CommandBack>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    expect(screen.queryByRole('button', { name: 'back' })).not.toBeInTheDocument();
  });
  it('does not draw a duplicate page header inside a Command workbench', () => {
    render(
      <FlowPresentationProvider value="command">
        <SubPageLayout title="Earn" footer={<button>Continue</button>}>
          <p>Position</p>
        </SubPageLayout>
      </FlowPresentationProvider>
    );
    expect(screen.queryByRole('heading', { name: 'Earn' })).not.toBeInTheDocument();
    expect(screen.getByText('Position')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });
  it('renders the shared page header with the title and a back button that calls onBack', () => {
    const onBack = jest.fn();
    render(
      <SubPageLayout title="Keys" onBack={onBack} data-testid="page">
        <p>content</p>
      </SubPageLayout>
    );

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('heading', { level: 1, name: 'Keys' })).toBeInTheDocument();
    // The header block (row and rule) takes the page's 16px margin, like the body and the footer.
    expect(header).toHaveClass('min-h-15');
    expect(header.parentElement).toHaveClass('px-4');
    fireEvent.click(screen.getByTestId('page-back'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('reserves control clearance in a no-footer scroller without duplicating the footer floor', () => {
    const { rerender } = render(
      <SubPageLayout data-testid="page">
        <button>Row</button>
      </SubPageLayout>
    );
    expect(body(screen.getByTestId('page')).className).toContain('--wallet-control-safe-bottom,0px');
    rerender(
      <SubPageLayout data-testid="page" footer={<button>Continue</button>}>
        <button>Row</button>
      </SubPageLayout>
    );
    expect(body(screen.getByTestId('page')).className).not.toContain('--wallet-control-safe-bottom');
  });

  it('scrolls only the body, with the 16px gutter and 20px between sections', () => {
    render(
      <SubPageLayout title="Keys" data-testid="page">
        <section data-testid="one" />
        <section data-testid="two" />
      </SubPageLayout>
    );

    const page = screen.getByTestId('page');
    const scroller = body(page);
    expect(scroller).toHaveClass('overflow-y-auto', 'min-h-0', 'flex-1', 'px-4', 'gap-5');
    expect(screen.getByTestId('one').parentElement).toBe(scroller);
    expect(screen.getByTestId('two').parentElement).toBe(scroller);
    // Neither the header nor the root scrolls: only the body does.
    expect(page).not.toHaveClass('overflow-y-auto');
    expect(screen.getByRole('banner')).toHaveClass('shrink-0');
  });

  it('pins the footer under the body with the page margin, its buttons 10px apart', () => {
    render(
      <SubPageLayout title="Keys" data-testid="page" footer={<button type="button">Rotate</button>}>
        <p>content</p>
      </SubPageLayout>
    );

    const page = screen.getByTestId('page');
    const pinned = footer(page)!;
    // A sibling after the scroller, not inside it: it stays put while the body scrolls.
    expect(pinned.parentElement).toBe(page);
    expect(pinned.previousElementSibling).toBe(body(page));
    expect(pinned).toHaveClass('shrink-0', 'flex', 'gap-2.5', 'px-4');
    // The flow footer's keyboard-aware cushion, not a flat `pb-4`: it reserves the bar's room only inside
    // TabLayout's root (a sub-page's slide page gets 1rem), and `data-navbar-cushion` is what collapses it
    // once `body[data-hide-navbar]` says the bar is down.
    expect(pinned.className).toContain('var(--keyboard-height,0px)');
    expect(pinned.getAttribute('data-navbar-cushion')).toBe('true');
    expect(pinned).not.toHaveClass('flex-col');
    expect(pinned).not.toHaveClass('[&>*]:flex-none');
    expect(within(pinned).getByRole('button', { name: 'Rotate' })).toBeInTheDocument();
  });

  it('pins it through the flow footer, so the CTA rides the keyboard instead of jumping', () => {
    (useSlideOnReflow as jest.Mock).mockClear();
    render(
      <SubPageLayout title="Keys" data-testid="page" footer={<button type="button">Rotate</button>}>
        <p>content</p>
      </SubPageLayout>
    );

    const pinned = footer(screen.getByTestId('page'))!;
    // FlowFooter's own spacing above the CTA, and its slide on every reflow the keyboard causes.
    expect(pinned).toHaveClass('pt-3');
    const observed = (useSlideOnReflow as jest.Mock).mock.calls.map(([ref]) => ref.current);
    expect(observed).toContain(pinned);
  });

  it('keeps the flat 16px margin, with no navbar cushion, when the page opts out', () => {
    render(
      <SubPageLayout
        title="Keys"
        data-testid="page"
        footerNavbarCushion={false}
        footer={<button type="button">Rotate</button>}
      >
        <p>content</p>
      </SubPageLayout>
    );

    const pinned = footer(screen.getByTestId('page'))!;
    expect(pinned).toHaveClass('pb-[calc(1rem+var(--wallet-control-safe-bottom,0px))]', 'pt-3');
    expect(pinned.className).not.toContain('var(--keyboard-height,0px)');
    expect(pinned).not.toHaveAttribute('data-navbar-cushion');
  });

  it('stacks the footer on request, each child at its own height, and renders none without one', () => {
    const { rerender } = render(
      <SubPageLayout title="Keys" data-testid="page" footer={<button type="button">a</button>} footerLayout="stack">
        <p>content</p>
      </SubPageLayout>
    );
    expect(footer(screen.getByTestId('page'))).toHaveClass('flex-col', '[&>*]:flex-none');

    rerender(
      <SubPageLayout title="Keys" data-testid="page">
        <p>content</p>
      </SubPageLayout>
    );
    expect(footer(screen.getByTestId('page'))).toBeNull();
  });

  it('takes its header from the route that opened it, and lets the page override it', () => {
    const onBack = jest.fn();
    const { rerender } = render(
      <SubPageHeaderProvider value={{ title: 'From route', onBack, focusTitleOnMount: true }}>
        <SubPageLayout>
          <p>content</p>
        </SubPageLayout>
      </SubPageHeaderProvider>
    );

    const heading = screen.getByRole('heading', { level: 1, name: 'From route' });
    expect(heading).toHaveFocus();
    fireEvent.click(screen.getByTestId('page-back'));
    expect(onBack).toHaveBeenCalledTimes(1);

    rerender(
      <SubPageHeaderProvider value={{ title: 'From route', onBack }}>
        <SubPageLayout title="Own title">
          <p>content</p>
        </SubPageLayout>
      </SubPageHeaderProvider>
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Own title' })).toBeInTheDocument();
  });

  it('keeps the focus policy of the provider above a nested one that sets only a title', () => {
    render(
      <SubPageHeaderProvider value={{ focusTitleOnMount: true }}>
        <SubPageHeaderProvider value={{ title: 'Nested' }}>
          <SubPageLayout>
            <p>content</p>
          </SubPageLayout>
        </SubPageHeaderProvider>
      </SubPageHeaderProvider>
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Nested' })).toHaveFocus();
  });

  it('omits the header row when there is neither a title nor a back button', () => {
    render(
      <SubPageLayout data-testid="page">
        <p>content</p>
      </SubPageLayout>
    );

    expect(screen.queryByRole('banner')).toBeNull();
  });

  it('disables inherited header back and clears Command back when backDisabled is true without sprouting a header', () => {
    const onBack = jest.fn();
    const { rerender } = render(
      <SubPageLayout data-testid="page" backDisabled>
        <p>content</p>
      </SubPageLayout>
    );
    expect(screen.queryByRole('banner')).toBeNull();

    rerender(
      <SubPageHeaderProvider value={{ title: 'From route', onBack }}>
        <SubPageLayout backDisabled>
          <p>content</p>
        </SubPageLayout>
      </SubPageHeaderProvider>
    );

    expect(screen.getByTestId('page-back')).toBeDisabled();
    fireEvent.click(screen.getByTestId('page-back'));
    expect(onBack).not.toHaveBeenCalled();

    rerender(
      <SubPageHeaderProvider value={{ title: 'From route', onBack }}>
        <SubPageLayout backDisabled={false}>
          <p>content</p>
        </SubPageLayout>
      </SubPageHeaderProvider>
    );
    expect(screen.getByTestId('page-back')).toBeEnabled();
    fireEvent.click(screen.getByTestId('page-back'));
    expect(onBack).toHaveBeenCalledTimes(1);

    rerender(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandBack>
            <SubPageLayout title="From route" onBack={onBack} backDisabled>
              <p>content</p>
            </SubPageLayout>
          </CommandBack>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    expect(screen.queryByRole('button', { name: 'back' })).not.toBeInTheDocument();

    rerender(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandBack>
            <SubPageLayout title="From route" onBack={onBack} backDisabled={false}>
              <p>content</p>
            </SubPageLayout>
          </CommandBack>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it('does not typecheck with both bodyRef and onSubmit - the body is a div or a form, not both', () => {
    // @ts-expect-error bodyRef and onSubmit are mutually exclusive at the type level.
    const element = <SubPageLayout bodyRef={{ current: null }} onSubmit={() => {}} />;
    expect(element).toBeTruthy();
  });
});

describe('SubPageSection', () => {
  it('labels the section, then its muted description, content and footnote', () => {
    render(
      <SubPageSection title="Rotate device key" description="What it does" footnote="Small print" data-testid="s">
        <button type="button">Rotate</button>
      </SubPageSection>
    );

    const section = screen.getByTestId('s');
    expect(section.tagName).toBe('SECTION');
    expect(within(section).getByRole('heading', { level: 2, name: 'Rotate device key' })).toHaveClass(
      'text-label',
      'text-muted'
    );
    // A description is a paragraph (body); a footnote under a control is secondary copy.
    expect(screen.getByText('What it does')).toHaveClass('text-body', 'text-muted');
    expect(screen.getByText('Small print')).toHaveClass('text-body-sm', 'text-muted');

    const order = Array.from(section.querySelectorAll('h2, div, button')).map(el => el.textContent);
    expect(order.indexOf('What it does')).toBeLessThan(order.indexOf('Rotate'));
    expect(order.indexOf('Rotate')).toBeLessThan(order.indexOf('Small print'));
  });

  it('drops the label a level under a hero heading', () => {
    render(<SubPageSection title="Details" titleAs="h3" />);

    expect(screen.getByRole('heading', { level: 3, name: 'Details' })).toBeInTheDocument();
  });

  it('draws the label as the 16px section title on request', () => {
    render(<SubPageSection title="Account" titleSize="md" />);

    const heading = screen.getByRole('heading', { level: 2, name: 'Account' });
    expect(heading).toHaveClass('text-row-title', 'text-muted');
    expect(heading).not.toHaveClass('text-label');
  });

  it('renders only what it is given', () => {
    render(
      <SubPageSection data-testid="s">
        <p>only content</p>
      </SubPageSection>
    );

    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByTestId('s').children).toHaveLength(1);
  });
});

describe('SubPageLayout — close', () => {
  it('puts a close button in the header for a dismissed page', () => {
    const onClose = jest.fn();
    render(
      <SubPageLayout title="Forgot password" onClose={onClose}>
        <div />
      </SubPageLayout>
    );
    fireEvent.click(screen.getByTestId('page-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
  });
});

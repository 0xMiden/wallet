import * as React from 'react';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef } from 'react';

import { useTranslation } from 'react-i18next';
import { Drawer as VaulDrawer } from 'vaul';

import { IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { HeaderRule } from 'components/ui/HeaderRule';
import { IconButton } from 'components/ui/IconButton';
import { Popover, PopoverAlign } from 'components/ui/Popover';
import { installSheetKeyframes, sheetMotionVars } from 'lib/animation';
import { useOverlayScreenKey } from 'lib/e2e/useOverlayScreenKey';
import { useCloseOnBack } from 'lib/mobile/useCloseOnBack';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { isExtension, isIOS } from 'lib/platform';

import { HOST_MODAL_LAYER, useImperativeModalFocus } from './host-modal';
import { cn } from './util';

/** Set when the drawer renders as a dropdown under its control instead of a sheet. */
interface AnchoredDrawer {
  anchorRef: React.RefObject<HTMLElement | null>;
  align: PopoverAlign;
  screenKey?: string;
  titleId: string;
  dismiss: () => void;
}

interface DrawerContextValue {
  open: boolean;
  onClose: () => void;
  anchored?: AnchoredDrawer;
}

const DrawerContext = createContext<DrawerContextValue>({ open: false, onClose: () => {} });

interface DrawerProps {
  /** A sheet opened inside an existing Drawer uses Vaul's coordinated nested root. */
  nested?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  /**
   * Names this drawer's overlay screen-key segment (`drawer:<screenKey>`).
   * Omit to fall back to the generic `drawer` id — open/close is still
   * captured, just without a per-drawer label. E2E-only; no visual effect.
   */
  screenKey?: string;
  /**
   * `false` makes the sheet close only when the caller sets `open` to false: no drag down, press
   * outside or Escape closes it on its own. Callers that want Escape handle it on `DrawerContent`.
   */
  dismissible?: boolean;
  /**
   * Skip vaul's Safari body pin and its black body paint on open. vaul keeps the pinned body's
   * previous position in one module-level slot and restores it when ANY sheet closes, so a sheet
   * opened over another sheet passes this to leave the pin of the one beneath in place. That pin
   * is all it protects: vaul's scale cleanup (`useScaleBackground`) still resets
   * `body.style.background` 500ms after this sheet closes, with no `noBodyStyles` guard, so on the
   * extension a sheet closing over an open drawer still clears that drawer's black background.
   */
  noBodyStyles?: boolean;
  /**
   * Mobile back closes an open sheet, ahead of any page handler. `false` for a sheet its host's page
   * handler closes instead (the send and swap pickers, which that handler guards); a sheet that is not
   * dismissible never closes on back by itself either.
   */
  closeOnBack?: boolean;
  /**
   * The control that opens the drawer. In Command the drawer then opens as a dropdown hanging from
   * it, not as a sheet: Command has no bottom sheets. Compact ignores it.
   */
  anchorRef?: React.RefObject<HTMLElement | null>;
  align?: PopoverAlign;
}

/** Mounted only while an open sheet closes on back, so it registers on top and unregisters on close. */
function CloseOnBack({ close }: { close: () => void }) {
  useCloseOnBack(true, close);
  return null;
}

export const useIsInDrawer = () => useContext(DrawerContext).open;

function Drawer(props: DrawerProps) {
  const command = useFlowPresentation() === 'command';
  return command && props.anchorRef ? (
    <DropdownDrawer {...props} anchorRef={props.anchorRef} />
  ) : (
    <SheetDrawer {...props} />
  );
}

const noop = () => {};

function DropdownDrawer({
  open = false,
  onOpenChange,
  children,
  screenKey,
  dismissible,
  anchorRef,
  align = 'start'
}: DrawerProps & { anchorRef: React.RefObject<HTMLElement | null> }) {
  const onClose = useCallback(() => onOpenChange?.(false), [onOpenChange]);
  const titleId = useId();
  const dismiss = dismissible === false ? noop : onClose;
  return (
    <DrawerContext.Provider value={{ open, onClose, anchored: { anchorRef, align, screenKey, titleId, dismiss } }}>
      {children}
    </DrawerContext.Provider>
  );
}

function SheetDrawer({
  nested = false,
  open = false,
  onOpenChange,
  children,
  screenKey,
  dismissible,
  noBodyStyles,
  closeOnBack = true
}: DrawerProps) {
  const Root = nested ? VaulDrawer.NestedRoot : VaulDrawer.Root;
  const onClose = useCallback(() => onOpenChange?.(false), [onOpenChange]);
  // Keep the bottom tab navbar hidden while any drawer is open.
  useHideNavbarWhileOpen(open);
  // Layout, not passive: the sheet's animation must find its @keyframes on the first style pass.
  useLayoutEffect(() => installSheetKeyframes(), []);
  useOverlayScreenKey(open, screenKey ? `drawer:${screenKey}` : 'drawer');
  return (
    <DrawerContext.Provider value={{ open, onClose }}>
      {open && dismissible !== false && closeOnBack && <CloseOnBack close={onClose} />}
      <Root
        open={open}
        autoFocus
        onOpenChange={onOpenChange}
        shouldScaleBackground={isExtension()}
        direction="bottom"
        dismissible={dismissible}
        noBodyStyles={noBodyStyles}
        // vaul pins the page behind a sheet only when the user agent says Safari, which the iOS
        // app's WebView never does, so a swipe down on the sheet scrolled the page beneath with it.
        // Its touch lock stops that and still lets scroll areas inside the sheet scroll.
        disablePreventScroll={!isIOS()}
      >
        {children}
      </Root>
    </DrawerContext.Provider>
  );
}

/**
 * The sheet itself. It must never clip (`overflow-hidden` on it): the open spring overshoots, and
 * vaul's `::after` skirt under the sheet fills the gap only while the sheet does not cut it off. A
 * sheet whose content outgrows the cap scrolls an inner `min-h-0` column instead.
 */
interface DrawerContentProps extends Omit<
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Content>,
  'children' | 'className'
> {
  className?: string;
  overlayClassName?: string;
  children: React.ReactNode;
  /** The visual handle is hidden by default. Vaul still handles sheet drag
   *  gestures; pass `hideHandle={false}` to show the handle affordance. */
  hideHandle?: boolean;
}

/**
 * Rendered inside a closed sheet, which stays on the page only through its exit animation. Its
 * capture listener records each press there before Radix's bubble-phase one holds it as outside, and
 * it is a layout effect so no press between the closing commit and a passive flush goes unrecorded.
 */
function ClosingPressRecorder({ pressRef }: { pressRef: React.MutableRefObject<PointerEvent | null> }) {
  useLayoutEffect(() => {
    const record = (event: PointerEvent) => {
      pressRef.current = event;
    };
    document.addEventListener('pointerdown', record, true);
    return () => document.removeEventListener('pointerdown', record, true);
  }, [pressRef]);
  return null;
}

function DrawerContent(props: DrawerContentProps) {
  const { open, anchored } = useContext(DrawerContext);
  if (!anchored) return <SheetContent {...props} />;
  return (
    <Popover
      open={open}
      onClose={anchored.dismiss}
      anchorRef={anchored.anchorRef}
      align={anchored.align}
      aria-labelledby={anchored.titleId}
      screenKey={anchored.screenKey}
      data-testid={(props as { 'data-testid'?: string })['data-testid']}
    >
      {props.children}
    </Popover>
  );
}

function SheetContent({
  className,
  overlayClassName,
  children,
  hideHandle = true,
  forceMount,
  style,
  onPointerDownOutside,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: DrawerContentProps) {
  const { open } = useContext(DrawerContext);
  const command = useFlowPresentation() === 'command';
  const focus = useImperativeModalFocus();
  // Radix holds a press outside the sheet until its click, and a closing sheet still holds one: when
  // that click reopens this sheet (the swap's two pills share one picker), the held dismissal closes it
  // again. A press that began while the sheet was closed is never a press outside the open sheet.
  const closingPress = useRef<PointerEvent | null>(null);
  // Once dismissed, the sheet and its `fixed inset-0` overlay stay mounted through the 500ms exit and
  // would swallow the tap aimed at what they uncover, so they stop taking pointer events. It must be an
  // inline style spread last: Radix writes inline `pointer-events: auto` on the overlay and on the
  // content's dismissable layer, and an inline declaration outranks any class.
  const inertWhileClosing = open ? undefined : ({ pointerEvents: 'none' } as const);

  return (
    <VaulDrawer.Portal forceMount={forceMount}>
      {/* A plain scrim, one token in both themes: dimming the page is the whole job, and a frosted
          blur over it only smears whatever is underneath. */}
      <VaulDrawer.Overlay
        style={{ ...sheetMotionVars, ...inertWhileClosing }}
        className={cn('fixed inset-0 bg-scrim', HOST_MODAL_LAYER, overlayClassName)}
      />
      <VaulDrawer.Content
        data-slot="drawer-content"
        aria-describedby={undefined}
        // The tab-bar springs: the durations and easings `main.css` reads off these elements.
        style={{ ...sheetMotionVars, ...style, ...inertWhileClosing }}
        onOpenAutoFocus={event => {
          focus.remember();
          onOpenAutoFocus?.(event);
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event);
          if (!event.defaultPrevented) focus.restore(event);
        }}
        onPointerDownOutside={event => {
          onPointerDownOutside?.(event);
          if (event.detail.originalEvent === closingPress.current) event.preventDefault();
        }}
        className={cn(
          // pb: the sheet is fixed to the viewport bottom, so body's safe-area /
          // keyboard padding (mobile.html) doesn't reach it — pad past the
          // Android nav bar / iOS home indicator AND the iOS soft keyboard
          // (--keyboard-height, see lib/mobile/keyboard-inset.ts) ourselves
          // (env() and the var are 0 on extension/Android). The padding snaps:
          // only the transform transitions, so main.css's sheet spring, which
          // lands on every transitioned property, never animates the inset.
          'fixed inset-x-0 bottom-0 flex max-h-[80vh] flex-col rounded-t-[28px] bg-page text-body-sm outline-none',
          'pb-[max(env(safe-area-inset-bottom),var(--keyboard-height,0px))] transition-transform',
          HOST_MODAL_LAYER,
          command && 'text-ink',
          // An unanchored sheet in Command is a prompt, so it sits centred as a dialog; the skirt below goes.
          command && 'inset-0 m-auto h-fit w-[min(26rem,calc(100vw-2rem))] rounded-[28px] pb-0 after:hidden',
          className
        )}
        data-command-dialog={command ? '' : undefined}
        {...props}
      >
        {!open && <ClosingPressRecorder pressRef={closingPress} />}
        {!hideHandle && (
          <div className="flex cursor-grab items-center justify-center pt-6 pb-2 active:cursor-grabbing">
            <VaulDrawer.Handle className="h-[5px] w-9 shrink-0 rounded-full bg-fill-pressed opacity-100" />
          </div>
        )}
        {children}
      </VaulDrawer.Content>
    </VaulDrawer.Portal>
  );
}

/**
 * The one sheet header, used by every drawer in the app: a left-aligned `DrawerTitle` and a bare
 * close X on the right (unless `closeButton` is false), on the 16px sheet margin, then the `HeaderRule` a page header ends
 * with, so a sheet opens the way a tab root does: its title at the tab title's size. A `DrawerDescription` goes under the header, not
 * in it: the row centres the close on its content, so a paragraph beside it pushed the close off
 * the title's line. The close reads `onClose` from the drawer
 * context, so the handle-less default needs no extra wiring.
 */
function DrawerHeader({
  className,
  children,
  closeButton = true
}: {
  className?: string;
  children?: React.ReactNode;
  /** `false` leaves the X off a sheet that a tap outside, a swipe down and Back already close. */
  closeButton?: boolean;
}) {
  const { t } = useTranslation();
  const { onClose, anchored } = useContext(DrawerContext);
  // A dropdown closes on a press outside: it needs no close button or rule, only its label.
  if (anchored)
    return (
      <div data-slot="drawer-header" className="px-4 pt-3 pb-1">
        {children}
      </div>
    );
  return (
    <div data-slot="drawer-header" className={cn('w-full shrink-0 px-4 pt-5 pb-3', className)}>
      <div className="flex items-center justify-between gap-3 pb-2">
        {/* A title in the header takes the tab title's size; a `DrawerTitle` outside it (an
            `AlertSheet`'s question) keeps its own. */}
        <div className="flex min-w-0 flex-col gap-0.5 [&>[data-slot=drawer-title]]:text-title-tab">{children}</div>
        {closeButton && <IconButton icon={IconName.Close} label={t('close')} appearance="bare" onClick={onClose} />}
      </div>
      <HeaderRule />
    </div>
  );
}

function DrawerFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="drawer-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />;
}

function DrawerTitle({ className, children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const { anchored } = useContext(DrawerContext);
  if (anchored)
    return (
      <h2 id={anchored.titleId} data-slot="drawer-title" className="text-label text-muted" {...props}>
        {children}
      </h2>
    );
  return (
    <VaulDrawer.Title
      data-slot="drawer-title"
      className={cn('text-left text-title-section text-ink', className)}
      {...props}
    >
      {children}
    </VaulDrawer.Title>
  );
}

function DrawerDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const { anchored } = useContext(DrawerContext);
  if (anchored)
    return (
      <p
        data-slot="drawer-description"
        className={cn('px-4 pb-2 text-caption-heading text-muted', className)}
        {...props}
      />
    );
  return (
    <VaulDrawer.Description
      data-slot="drawer-description"
      className={cn('px-4 pb-2 text-caption-heading text-muted', className)}
      {...props}
    />
  );
}

const DrawerTrigger = VaulDrawer.Trigger;
const DrawerClose = VaulDrawer.Close;
const DrawerPortal = VaulDrawer.Portal;
const DrawerOverlay = VaulDrawer.Overlay;

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription
};

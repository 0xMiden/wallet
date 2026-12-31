import React, { useEffect, useLayoutEffect, useRef } from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { ClearFieldButton } from 'components/ui/ClearFieldButton';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { HeaderRule } from 'components/ui/HeaderRule';
import { Pill } from 'components/ui/Pill';
import { TokenAmount } from 'components/ui/TokenAmount';
import { cancelSpring, durations, easings, playSpring, resolveTransition, springs } from 'lib/animation';
import { type AmountDisplayOptions, formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { Drawer, DrawerContent, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';

import * as s from './styles';
import type { DepositAmountValue, DepositFee, DepositLayout } from './types';

/** How a deposit amount is rounded on screen: up for what the user pays, down for what arrives. */
export type DepositRounding = 'up' | 'down';

/**
 * The display text of an amount, without a symbol. `exact` shows every digit, for an amount the
 * user typed or must send. `precisionSymbol` gives the token its own number of digits, as `DepositAmount` does (ETH
 * shows more). Display only, never transaction input.
 */
export function depositAmountText(
  value: DepositAmountValue,
  rounding: DepositRounding | 'exact',
  precisionSymbol?: string
): string {
  switch (rounding) {
    case 'exact':
      return formatAmountDisplay(value.amount, { decimals: value.decimals, formatting: 'exact' });
    case 'up':
    case 'down':
      return formatAmountDisplay(value.amount, { decimals: value.decimals, rounding, symbol: precisionSymbol });
  }
}

/** The exact decimal text of an amount, with no grouping: what a copy writes and what a deposit must match. */
export function depositExactText(value: DepositAmountValue): string {
  return formatAmountDisplay(value.amount, { decimals: value.decimals, formatting: 'exact', grouping: false });
}

/** The text of an estimated amount ("≈ 1.71"). */
const estimatedText = (text: string): string => `≈ ${text}`;

/** An amount with its symbol, through `TokenAmount`. `exact` shows every digit (an amount the user must send). */
export const DepositAmount: React.FC<{
  value: DepositAmountValue;
  symbol: string;
  rounding: DepositRounding | 'exact';
  /** The amount is an estimate: it reads "≈ 1.71 USDCx". */
  estimated?: boolean;
  className?: string;
  symbolClassName?: string;
  'data-testid'?: string;
}> = ({ value, symbol, rounding, estimated = false, className, symbolClassName, 'data-testid': dataTestId }) => {
  const options: Pick<AmountDisplayOptions, 'formatting' | 'rounding'> =
    rounding === 'exact' ? { formatting: 'exact' } : { formatting: 'adaptive', rounding };
  const renderText = estimated ? estimatedText : undefined;
  return value.decimals === undefined ? (
    <TokenAmount
      amount={value.amount}
      symbol={symbol}
      {...options}
      renderText={renderText}
      className={className}
      symbolClassName={symbolClassName}
      data-testid={dataTestId}
    />
  ) : (
    <TokenAmount
      amount={value.amount}
      decimals={value.decimals}
      symbol={symbol}
      {...options}
      renderText={renderText}
      className={className}
      symbolClassName={symbolClassName}
      data-testid={dataTestId}
    />
  );
};

/** The mock-up's "≈ $70.25 USD" line text. Empty while the value is not known. */
export function useUsdEstimateText(usd: number | undefined): string {
  const { t } = useTranslation();
  if (usd === undefined || !Number.isFinite(usd)) return '';
  return t('depositFlowUsdEstimate', { value: formatUsdDisplay(usd) });
}

/** The minus sign in front of a fee that the receipt takes off ("− 0.21 USDC"). */
const MINUS_PREFIX = '− ';

/** The bridge fee as one value: the quoted amount, a rate, or "None". */
export const DepositFeeValue: React.FC<{ fee: DepositFee; symbol: string; minusSign?: boolean }> = ({
  fee,
  symbol,
  minusSign = false
}) => {
  const { t } = useTranslation();
  switch (fee.kind) {
    case 'amount':
      return (
        <>
          {minusSign && MINUS_PREFIX}
          <DepositAmount value={fee.value} symbol={symbol} rounding="up" />
        </>
      );
    case 'rate':
      return <>{fee.text}</>;
    case 'none':
      return <>{t('none')}</>;
  }
};

export interface DepositFactRowProps {
  label: string;
  /** The amount's token: its logo is drawn before the value, as on every receipt amount row. */
  token?: { faucetId: string | undefined };
  children: React.ReactNode;
  'data-testid'?: string;
}

const FactCardLayout = React.createContext<DepositLayout>('mobile');

/** One label/value row of the deposit facts, drawn as the shared `DetailRow`. */
export const DepositFactRow: React.FC<DepositFactRowProps> = ({
  label,
  token,
  children,
  'data-testid': dataTestId
}) => {
  const layout = React.useContext(FactCardLayout);
  return (
    <DetailRow
      label={label}
      token={token}
      data-testid={dataTestId}
      className={cn(layout === 'extension' && s.DCARD_ROW_EXT)}
    >
      <span className="tabular-nums">{children}</span>
    </DetailRow>
  );
};

/**
 * The deposit facts: rows edge to edge on the page under the 4px rule, with hairlines between them, as on an
 * Activity receipt.
 */
export const DepositFactCard: React.FC<{
  children: React.ReactNode;
  layout?: DepositLayout;
  /** `false` when the rows already sit right under a rule of the screen's own. */
  rule?: boolean;
  className?: string;
  'data-testid'?: string;
}> = ({ children, layout = 'mobile', rule = true, className, 'data-testid': dataTestId }) => (
  <FactCardLayout.Provider value={layout}>
    <div data-testid={dataTestId} className={cn('text-left', className)}>
      <DetailCard face="heading" rule={rule}>
        {children}
      </DetailCard>
    </div>
  </FactCardLayout.Provider>
);

export type DepositNoticeKind = 'negative' | 'big' | 'inline';

/** The three notices of the mock-up: `.notice.neg`, `.notice.big` and `.notice`. */
export const DepositNotice: React.FC<{
  kind: DepositNoticeKind;
  title?: React.ReactNode;
  children?: React.ReactNode;
  icon?: IconName;
  role?: 'note' | 'status' | 'alert';
  action?: React.ReactNode;
  className?: string;
  'data-testid'?: string;
}> = ({
  kind,
  title,
  children,
  icon = IconName.WarningFill,
  role = 'note',
  action,
  className,
  'data-testid': dataTestId
}) => {
  const look = (() => {
    switch (kind) {
      case 'negative':
        return { box: s.NOTICE_NEG, icon: s.NOTICE_NEG_ICON, title: s.NOTICE_NEG_TITLE };
      case 'big':
        return { box: s.NOTICE_BIG, icon: s.NOTICE_BIG_ICON, title: s.NOTICE_BIG_TITLE };
      case 'inline':
        return { box: s.NOTICE, icon: s.NOTICE_ICON, title: 'block font-bold' };
    }
  })();
  return (
    <div role={role} data-kind={kind} data-testid={dataTestId} className={cn(look.box, className)}>
      <Icon name={icon} fill="currentColor" aria-hidden="true" className={look.icon} />
      <span className="flex min-w-0 flex-col">
        <span>
          {title !== undefined && <b className={look.title}>{title}</b>}
          {children}
        </span>
        {action}
      </span>
    </div>
  );
};

export interface DepositFieldProps {
  /** The field's accessible name; on screen the placeholder says it. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** The line under the field while it has no error. */
  hint?: string;
  /** The error under the field. The caller reports it (`useUserVisibleError`). */
  error?: string;
  /** Fills the field from the clipboard. Shown as a pill only while the field is empty. */
  onPaste?: () => void;
  'data-testid'?: string;
}

/**
 * An address field in the deposit views, set as the Send page's recipient: open text with no box that wraps, so a
 * pasted address shows whole, with its line and the Paste pill under it.
 */
export const DepositField: React.FC<DepositFieldProps> = ({
  label,
  value,
  onChange,
  placeholder,
  hint,
  error,
  onPaste,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const lineId = React.useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const shown = useRef(value);
  const line = error ?? hint;

  // Set via the ref because this repo's @types/react types enterKeyHint on inputs but not textareas.
  useEffect(() => fieldRef.current?.setAttribute('enterkeyhint', 'done'), []);

  // Grow with the text as it wraps, from the height it is drawn at and before paint, as Send's field does.
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const drawn = field.style.height ? parseFloat(getComputedStyle(field).height) : NaN;
    cancelSpring(field);
    field.style.height = 'auto';
    const next = field.scrollHeight;
    const previous = shown.current;
    shown.current = value;
    if (next === 0) {
      field.style.height = '';
      return;
    }
    playSpring(
      field,
      resolveTransition(reduceMotion, springs.standard),
      Number.isNaN(drawn) ? next : drawn,
      next,
      height => ({ height: `${height}px` }),
      'px'
    );
    // A whole address arriving or going fades; typing does not.
    if (!reduceMotion && Math.abs(value.length - previous.length) > 1 && (!value || !previous)) {
      field.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: durations.fast * 1000, easing: 'ease-out' });
    }
    // Only a new value moves the field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <div className={s.FIELD}>
      <HeaderRule />
      <div className={s.FIELD_ROW}>
        <textarea
          ref={fieldRef}
          rows={1}
          value={value}
          // An address is one line: a pasted line break is dropped, and Enter puts the keyboard away.
          onChange={event => onChange(event.target.value.replace(/[\r\n]+/g, ''))}
          onKeyDown={event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
          placeholder={placeholder}
          aria-label={label}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          aria-invalid={error !== undefined}
          aria-describedby={line === undefined ? undefined : lineId}
          className={cn(s.FIELD_INPUT, error !== undefined && 'text-negative-ink')}
          data-testid={dataTestId}
        />
        {value !== '' && (
          <ClearFieldButton
            onClear={() => {
              onChange('');
              // On a phone the keyboard would come up over the Paste pill that clearing brings back.
              if (isMobile()) fieldRef.current?.blur();
              else fieldRef.current?.focus();
            }}
            className="-my-2 -mr-3"
          />
        )}
      </div>
      {line !== undefined && (
        <p
          id={lineId}
          aria-live="polite"
          className={error === undefined ? s.FIELD_HINT : s.FIELD_ERROR}
          data-testid={dataTestId && `${dataTestId}-${error === undefined ? 'hint' : 'error'}`}
        >
          {line}
        </p>
      )}
      <AnimatePresence initial={false} mode="popLayout">
        {onPaste && value === '' && (
          <motion.div
            key="paste"
            className="mt-3 flex"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={resolveTransition(reduceMotion, { duration: durations.fast, ease: easings.standard })}
          >
            <Pill
              tone="outline"
              icon={<Icon name={IconName.FileCopy} size="xs" />}
              onClick={onPaste}
              data-testid={dataTestId && `${dataTestId}-paste`}
            >
              {t('paste')}
            </Pill>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export interface DepositSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Names the drawer for the E2E overlay key. */
  screenKey: string;
  children: React.ReactNode;
  'data-testid'?: string;
}

/** `.sheet`: the shared `Drawer` with the mock-up's header (`.hd`, `.x32`) and rule, items 14px apart. */
export const DepositSheet: React.FC<DepositSheetProps> = ({
  open,
  onOpenChange,
  title,
  screenKey,
  children,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey={screenKey}>
      <DrawerContent className={cn(s.BASE, s.SHEET)} overlayClassName={s.SCRIM}>
        <div data-testid={dataTestId} className="contents">
          <div className={s.SHEET_HEAD}>
            <DrawerTitle className={s.SHEET_TITLE}>{title}</DrawerTitle>
            <button
              type="button"
              aria-label={t('close')}
              data-testid={dataTestId && `${dataTestId}-close`}
              className={s.X32}
              onClick={() => {
                hapticLight();
                onOpenChange(false);
              }}
            >
              <Icon name={IconName.Close} fill="currentColor" aria-hidden="true" className={s.ICON_18} />
            </button>
          </div>
          <div aria-hidden="true" className={s.SHEET_RULE} />
          <div className={s.SHEET_BODY}>{children}</div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};

/**
 * The class strings of the deposit-address mock-up (bread-deposit-R.html), one constant for each
 * mock-up class, with the mock-up's values. Colours are the wallet's theme tokens with the same
 * values. Sizes that the wallet has no type style for are written here once, so each value has one
 * place. The comment on each constant names the mock-up class.
 */
import type { DepositLayout } from './types';

/** `body`: Nunito 16/22, `ink`. Every deposit view starts from this base. */
export const BASE = 'face-heading font-heading text-[16px] leading-[22px] text-ink';

/** The space from the `PageHeader` rule to the content: the mock-up's top padding less the 8px under the rule. */
export const TOP_AFTER_HEADER: {
  amount: Record<DepositLayout, string>;
  body: Record<DepositLayout, string>;
  address: Record<DepositLayout, string>;
  processing: string;
} = {
  /** Pulled up on a phone: the large figure's line is 108px for 62px digits, which left it floating under the rule. */
  amount: { mobile: '-mt-5', extension: 'pt-[18px]' },
  /** `.body` padding-top 16px, 12px in the extension. */
  body: { mobile: 'pt-2', extension: 'pt-1' },
  /** `.h8` padding-top 18px, in the two layouts: the mock-up has no popup rule for `.h8`. */
  address: { mobile: 'pt-2.5', extension: 'pt-2.5' },
  /** `viewProcessing`'s `.body` padding-top 32px. */
  processing: 'pt-6'
};

/** `.body`: a column with 12px between items, 16px under the last one. */
export const BODY_STACK = 'flex flex-col gap-3 pb-4';

// Amount screen

/** `.tk4`: the 36px token-and-network button on `page` with a 1.5px `fill-pressed` edge. */
export const TK4 =
  'inline-flex h-9 shrink-0 self-center rounded-[18px] border-[1.5px] border-fill-pressed bg-page text-[15px] font-bold text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.tk4 .sg` (first segment). */
export const TK4_SEG = 'flex items-center gap-1.5 pr-2.5 pl-[5px]';
/** `.tk4 .sg + .sg`. */
export const TK4_SEG_NEXT = 'flex items-center gap-2 border-l-[1.5px] border-fill-pressed pr-2.5 pl-2';
/** `.tk4 svg`: 14px. */
export const ICON_14 = '!size-3.5 shrink-0';
/** `.tk4 .logo.sm`: 24px. */
export const LOGO_24 = '!h-6 !w-6';
/** A 12px glyph. */
export const ICON_12 = '!size-3 shrink-0';
/** `.rc3 > .tot`: the ruled total. */
export const TOT = 'flex items-start justify-between gap-3 pt-4 pb-3.5';
/** `.phone.ext .rc3 > .tot`. */
export const TOT_EXT = 'pt-3 pb-2.5';
/** `.rc3 .tot > span`. */
export const TOT_LABEL = 'whitespace-nowrap pt-[5px] font-extrabold text-ink';
/** `.rc3 .tot b`: 26/32 extrabold. */
export const TOT_VALUE =
  'flex flex-col items-end text-right text-[26px] leading-8 font-extrabold tabular-nums text-ink';
/** The inline 20px the mock-up sets on a total longer than 8 characters. */
export const TOT_VALUE_LONG = 'text-[20px]';
/** `.rc3 .tot small`. */
export const TOT_SMALL = 'min-h-[17px] text-[13px] leading-[17px] font-semibold text-muted';

// Notices

/** `.notice` in the phone: no surface, 13/17 `muted`, 16px `muted` glyph. */
export const NOTICE = 'flex gap-2 px-1 text-[13px] leading-[17px] text-muted';
export const NOTICE_ICON = 'size-4 shrink-0 text-muted';
/** `.notice.big` in the phone: on `fill`, 15/20 `ink`, 20px glyph. */
export const NOTICE_BIG = 'flex gap-2.5 rounded-2xl bg-fill py-3.5 pr-4 pl-3.5 text-[15px] leading-5 text-ink';
export const NOTICE_BIG_ICON = 'mt-px size-5 shrink-0 text-muted';
/** `.notice.big b`. */
export const NOTICE_BIG_TITLE = 'block text-[17px] leading-[22px] font-extrabold text-ink';
/** `.notice.neg`: `negative-ink` at 8% (12% in dark), 13/17 `ink`. */
export const NOTICE_NEG =
  'flex gap-2 rounded-2xl bg-negative-ink/8 py-3.5 pr-3.5 pl-3 text-[13px] leading-[17px] text-ink dark:bg-negative-ink/12';
export const NOTICE_NEG_ICON = 'size-4 shrink-0 text-negative-ink';
/** `.notice.neg b`. */
export const NOTICE_NEG_TITLE = 'block text-[14px] leading-[18px] font-bold text-negative-ink';
/** `.note`: 14/20 semibold `muted`. */
export const NOTE = 'px-1 text-[14px] leading-5 font-semibold text-muted';

// Review

/** `.heroA`. */
export const HERO_A = 'flex flex-col items-center gap-1.5 pt-0.5 pb-1 text-center';
/** `.heroA .lab`. */
export const HERO_A_LABEL = 'mt-2 text-[15px] font-bold text-muted';
/** The amount at the hero size every review and receipt uses. */
export const HERO_A_AMOUNT = 'text-hero-value tabular-nums text-ink [overflow-wrap:anywhere]';
/** The USD line under a hero amount, as on Swap review and the receipts. */
export const HERO_A_USD = 'text-body-sm font-bold text-muted';

// Detail card

/** `.phone.ext .dcard.f div`: the popup's tighter rows. */
export const DCARD_ROW_EXT = 'py-[9px]';

// Address

/** `.h8`. */
export const H8 = 'flex flex-col items-center pb-4 text-center';
/** `.lab8`: 18/24 bold `muted`. */
export const LAB8 = 'text-[18px] leading-6 font-bold text-muted';
/** `.lab8.s`. */
export const LAB8_S = 'mt-3.5 text-[16px] leading-[22px]';
/** `.amt8`: -0.02em; the size comes from `amountFontClass` and the line height from `AMT8_LEADING`. */
export const AMT8 =
  'mt-1.5 max-w-full text-center font-extrabold tracking-[-0.02em] tabular-nums text-ink [overflow-wrap:anywhere] disabled:cursor-default';
/**
 * `.amt8`: 1.05 line height. Put it after the size class in `cn()`: a size class removes a line-height class that
 * comes before it, and the amount then takes the 22px line of `BASE` and overlaps the lines above and below it.
 */
export const AMT8_LEADING = 'leading-[1.05]';
/** `.tok8`. */
export const TOK8 = 'mt-1.5 inline-flex items-center gap-2 text-[20px] leading-7 font-extrabold text-muted';
/** `.rcv8`. */
export const RCV8 =
  'mt-3.5 inline-flex items-center gap-[9px] rounded-full bg-fill py-2.5 pr-5 pl-[18px] text-[17px] leading-6 font-semibold tabular-nums text-muted';
/** `.rcv8 b`. */
export const RCV8_STRONG = 'inline-flex items-center gap-1.5 font-extrabold text-ink';
/** `.rule8`. */
export const RULE8 = 'mt-[18px] h-1 self-stretch rounded-full bg-fill';
/** `.adc8`. */
export const ADC8 =
  'mt-2 flex justify-center self-stretch rounded-2xl border border-hairline bg-page px-3 py-[18px] active:bg-fill disabled:cursor-default disabled:active:bg-page focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.adc8 .ad7`. */
export const AD7 =
  'flex min-w-0 flex-col items-center text-center text-[18px] leading-[27px] font-bold text-ink [overflow-wrap:anywhere]';
/** `.act8`. */
export const ACT8 = 'mt-3.5 flex gap-4';
/** `.a8`. */
export const A8 =
  'flex min-w-[76px] flex-col items-center gap-1.5 text-center text-[13px] leading-[18px] font-bold text-ink disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.a8 i`. */
export const A8_CIRCLE = 'grid size-14 place-items-center rounded-full bg-fill';
/** `.a8.lead i`: the send colour (`card-blue`). */
export const A8_CIRCLE_LEAD = 'bg-accent-send text-accent-send-on';
/** `.a8 i svg`: 20px. */
export const ICON_20 = '!size-5 shrink-0';
/** `.h8 .dcard`. */
export const H8_DCARD = 'mt-[18px] self-stretch';
/** `.h8 .notice`. */
export const H8_NOTICE = 'mt-4 self-stretch text-left';
/** `.wait4`: the waiting strip. */
export const WAIT4 = 'flex items-center gap-3 border-t border-hairline px-5 pt-3.5';
/** `.wait4 b`. */
export const WAIT4_TITLE = 'block text-[15px] leading-5 font-extrabold text-ink';
/** `.wait4 small`. */
export const WAIT4_SMALL = 'text-[13px] leading-[18px] font-semibold tabular-nums text-muted';
/** `.dot4`: 22px ring, `fill-pressed` with a send-colour top, one turn a second. */
export const DOT4 =
  'size-[22px] shrink-0 rounded-full border-[3px] border-fill-pressed border-t-accent-send motion-safe:animate-spin';

// QR sheet

/** `.qrcard` in a sheet: 248px, white, a hairline edge, 10px inside (8px of it is the QR's own). */
export const QRCARD = 'size-[248px] shrink-0 self-center rounded-2xl border border-hairline bg-pure-white p-0.5';

// Home row

/** `.phone .pend`. */
export const PEND =
  'grid w-full grid-cols-[36px_1fr_auto] items-center gap-3 rounded-2xl bg-fill py-3 pr-3.5 pl-3 text-left text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.phone .pend .dot`. */
export const PEND_DOT = 'size-9 rounded-full border-4 border-page border-t-ink motion-safe:animate-spin';
/** `.pend b`. */
export const PEND_TITLE = 'block leading-5 font-extrabold';
/** `.pend small`. */
export const PEND_SMALL = 'text-[13px] leading-[17px] font-semibold';

// Sheets

/** `.sheet`: padding 20 16 30 (plus the safe area), 14px between items, at most 78% of the screen. */
export const SHEET = 'max-h-[78vh] gap-3.5 px-4 pt-5 pb-[calc(30px+env(safe-area-inset-bottom))]';
/** `.sheet .hd`. */
export const SHEET_HEAD = 'flex items-center justify-between';
/** `.x32`: a 32px `fill` circle with an 18px `ink` glyph. */
export const X32 =
  'grid size-8 shrink-0 place-items-center rounded-full bg-fill text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.x32 svg`. */
export const ICON_18 = '!size-[18px] shrink-0';
/** `.rule` in a sheet: 4px on `fill`. */
export const SHEET_RULE = 'h-1 shrink-0 rounded-full bg-fill';
/** The sheet's items under the rule, 14px apart; they scroll when the sheet is full. */
export const SHEET_BODY = 'flex min-h-0 flex-col gap-3.5 overflow-y-auto overscroll-y-contain';
/** `.scrim`: black at 40%. */
export const SCRIM = 'bg-pure-black/40';
/** `.sheet .hd h2`: 28/34 extrabold. */
export const SHEET_TITLE = 'text-[28px] leading-[34px] font-extrabold text-ink';
/** `.lgroup`. */
export const LGROUP = 'overflow-hidden rounded-2xl bg-fill';
/** `.lg`. */
export const LG =
  'grid w-full grid-cols-[40px_1fr_auto] items-center gap-3 px-4 py-3 text-left font-bold text-ink active:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-primary disabled:cursor-default disabled:opacity-50';
// Route row

/** The Route row: its label over the arrival time, and the route at the end. */
export const RT_ROW =
  'group/route flex min-h-[68px] w-full items-center justify-between gap-4 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** The row's label: both texts share one cell while one gives way to the other. */
export const RT_LABEL = 'grid min-w-0 text-[14px] leading-5 font-semibold text-ink';
export const RT_SMALL = 'block text-[14px] leading-5 font-semibold tabular-nums text-muted';
/** The route as a control: the 36px outlined pill of the token button. */
export const RT_PILL =
  'relative flex h-9 shrink-0 items-center gap-[7px] pr-[11px] pl-3.5 text-[15px] leading-5 font-bold text-ink';
export const RT_PILL_EDGE = 'absolute inset-0 border-[1.5px] border-fill-pressed bg-page';
/** One route of the list. */
export const RT_OPTION =
  'flex min-h-[62px] w-full items-center gap-3 border-b border-hairline py-2 text-left active:opacity-60 disabled:cursor-default disabled:active:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
export const RT_NAME = 'text-[16px] leading-[22px] font-bold text-ink';
export const RT_MARK =
  'relative size-[22px] shrink-0 rounded-full border-2 border-[color-mix(in_srgb,var(--ds-ink)_28%,transparent)]';
export const RT_MARK_ON = 'absolute -inset-0.5 grid place-items-center rounded-full bg-accent-send text-accent-send-on';

// Token sheet

/** `.search`: a 44px `fill` pill, 16px inside, a 20px `muted` glyph 10px from the field. */
export const SEARCH =
  'flex h-11 shrink-0 items-center gap-2.5 rounded-[22px] bg-fill px-4 font-semibold text-muted focus-within:shadow-[0_0_0_2px_var(--ds-ink)]';
/** `.search input`: 16/22 semibold `ink`, no frame. */
export const SEARCH_INPUT =
  'min-w-0 flex-1 border-0 bg-transparent p-0 text-[16px] leading-[22px] font-semibold text-ink outline-none placeholder:text-muted';
/** `.nets`: the network chips in one row that scrolls sideways, edge to edge over the sheet's 16px gutter. */
export const NETS = '-mx-4 shrink-0 px-4';
/** `p.sec`: 13/18 bold `muted`, 12px above (none for the first) and 2px under. */
export const SEC = 'pt-3 pb-0.5 text-[13px] leading-[18px] font-bold text-muted first:pt-0';
/** `.asset`: logo, name and subtitle, mark; 10px above and under. */
export const ASSET =
  'grid w-full grid-cols-[36px_1fr_auto] items-center gap-2 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';
/** `.asset b`. */
export const ASSET_NAME = 'block leading-5 font-bold text-ink';
/** `.asset small`. */
export const ASSET_SMALL = 'text-[13px] leading-[19px] font-semibold text-muted';
// Field (not in the mock-up: the refund address of a NEAR Intents deposit from a chain with no wallet address)

/** The field: a rule over it, then the text, its line and the Paste pill. */
export const FIELD = 'flex flex-col pt-2';
export const FIELD_ROW = 'flex items-start pt-4';
/** The type of the Send page's recipient field. */
export const FIELD_INPUT =
  'block min-w-0 flex-1 resize-none overflow-hidden bg-transparent p-0 text-entry-address wrap-break-word text-ink caret-accent-primary outline-none placeholder:text-muted/70';
/** The line under the field: `.notice` type (13/17), `muted`. */
export const FIELD_HINT = 'pt-1.5 text-[13px] leading-[17px] font-semibold text-muted';
/** The error line under the field: `.notice.neg b` colour. */
export const FIELD_ERROR = 'pt-1.5 text-[13px] leading-[17px] font-semibold text-negative-ink';

// Processing and success

/** `.body` of `viewProcessing` and `viewSuccess`: 16px between items. */
export const STATUS_STACK = 'flex flex-col gap-4 pb-4';
/** `viewSuccess`'s `.body` padding-top 40px (no header above it). */
export const SUCCESS_TOP = 'pt-10';
/** `.spin`: a 64px ring, 7px `fill-pressed` with a send-colour top, one turn a second. */
export const SPIN =
  'size-16 shrink-0 self-center rounded-full border-[7px] border-fill-pressed border-t-accent-send motion-safe:animate-spin';
/** `.phone .t24`: 22/28 extrabold, centred. */
export const T24 = 'text-center text-[22px] leading-7 font-extrabold text-ink';
/** `.phone .badge`: `fill`, 24px corners, 14px inside, 17/28 bold, items 10px apart. */
export const BADGE =
  'flex flex-wrap items-center justify-center gap-2.5 rounded-3xl bg-fill p-3.5 text-[17px] leading-7 font-bold text-ink';
/** `.badge span:first-child`: what was sent reads `muted`. */
export const BADGE_FROM = 'text-muted';
/** `.badge i`: a 24px `card-slate` disc with a white arrow. */
export const BADGE_ARROW =
  'grid size-6 place-items-center rounded-full bg-card-slate text-[14px] leading-none font-extrabold not-italic text-pure-white';
/** `.ps`: one step row, 14px 16px inside, the mark 12px from the text. */
export const PS = 'flex items-center gap-3 px-4 py-3.5 font-bold text-ink';
/** `.ps.wait`. */
export const PS_WAIT = 'text-muted';
/** `.ps i`: a 22px ring, 3px `fill-pressed`. */
export const PS_MARK = 'grid size-[22px] shrink-0 place-items-center rounded-full border-[3px] border-fill-pressed';
/** `.ps.done i`: the send colour, filled, with a 14px check. */
export const PS_MARK_DONE = 'border-0 bg-accent-send text-accent-send-on';
/** `.ps.now i`: the send colour ring, open at the top, one turn a second. */
export const PS_MARK_NOW = 'border-accent-send border-t-transparent motion-safe:animate-spin';
/** `.okc`: an 88px send-colour disc. */
export const OKC =
  'grid size-[88px] shrink-0 place-items-center self-center rounded-full bg-accent-send text-accent-send-on';
/** `.okc svg`: 44px. */
export const ICON_44 = '!size-11 shrink-0';

import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_TITLE_CACHE_STORAGE_KEY } from 'lib/predictions/config';
import type { PredictionCategory, PredictionScalarBounds } from 'lib/predictions/types';

export interface RawHip4SideSpec {
  name?: string;
}

export interface RawHip4OutcomeMetaEntry {
  outcome: number;
  name: string;
  description?: string;
  sideSpecs?: RawHip4SideSpec[];
  quoteToken?: string;
  question?: number;
  settled?: boolean;
  settledNamedOutcome?: string;
  closeTime?: number;
}

export interface RawHip4OutcomeTemplate {
  id?: string;
  name?: string;
  title?: string;
  question?: string;
  description?: string;
  category?: string;
  keywords?: unknown;
  role?: {
    standaloneOutcome?: {
      sideNames?: [string, string];
    };
    question?: unknown;
  };
}

export interface ResolvedOutcomeCopy {
  outcomeId: number;
  title: string;
  shortLabel: string;
  description: string;
  category: PredictionCategory;
  sideLabels: [string, string];
  sideShortLabels: [string, string];
  scalarBounds?: PredictionScalarBounds;
}

export interface CachedOutcomeTitleEntry {
  title: string;
  shortLabel: string;
  category: PredictionCategory;
  sideLabels: [string, string];
  scalarBounds?: PredictionScalarBounds;
  updatedAt: number;
}

const RAW_PIPE_SEGMENT_REGEX = /^[a-z][a-zA-Z0-9_]*:(?!\s*\/\/)\S*.*$/;
const RAW_TEMPLATE_TOKEN_REGEX = /\btemplate:[a-zA-Z0-9_-]+/gi;
const RAW_COIN_TOKEN_REGEX = /(?:^|\s)[#+]\d+\b/g;
const HIP4_DATE_TIME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/;
const TITLE_DATE_TIME_FORMAT = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
  timeZoneName: 'short'
});

/** Parses pipe-delimited `k:v|...` HIP-4 description strings into a lookup map. */
export function parsePipeVariables(description: string | undefined): Map<string, string> {
  const vars = new Map<string, string>();
  if (!description || typeof description !== 'string') return vars;
  const parts = description.split('|');
  for (const rawPart of parts) {
    const colonIdx = rawPart.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = rawPart.slice(0, colonIdx).trim();
    const val = rawPart.slice(colonIdx + 1).trim();
    if (key && val !== undefined) {
      vars.set(key, val);
    }
  }
  return vars;
}

/**
 * Strips residual internal HIP-4 tokens (`template:`, `k:v|...`, `#<enc>`, `+<enc>`)
 * so raw protocol markup never reaches UI text.
 */
export function sanitizePredictionDisplayText(raw: string | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const withoutMetadataSuffix = raw.replace(/\s*metadata=.*$/i, '');
  const keptSegments: string[] = [];
  for (const seg of withoutMetadataSuffix.split('|')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (RAW_PIPE_SEGMENT_REGEX.test(trimmed)) continue;
    keptSegments.push(trimmed);
  }
  let cleaned = keptSegments
    .join(' · ')
    .replace(RAW_TEMPLATE_TOKEN_REGEX, '')
    .replace(RAW_COIN_TOKEN_REGEX, ' ')
    .replace(/\$\{[^}]+\}/g, '')
    .replace(/\{[^}]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Trim orphaned leading/trailing separators created when stripping pipe pairs
  cleaned = cleaned.replace(/^[·:\-,\s]+|[·:\-,\s]+$/g, '').trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function interpolateTemplateVars(text: string, vars: Map<string, string>): string {
  return text.replace(/\$?\{([a-zA-Z0-9_.-]+)\}/g, (match, key: string) => {
    const replacement = vars.get(key);
    return replacement !== undefined && replacement.length > 0 ? replacement : match;
  });
}

function titleVariables(vars: Map<string, string>, keywords: unknown): Map<string, string> {
  if (!Array.isArray(keywords)) return vars;
  const displayVars = new Map(vars);
  for (const field of keywords) {
    if (!Array.isArray(field) || typeof field[0] !== 'string' || field[1] !== 'dateTime') continue;
    const match = vars.get(field[0])?.match(HIP4_DATE_TIME);
    if (!match) continue;
    const [, year, month, day, hour, minute] = match;
    const iso = `${year}-${month}-${day}T${hour}:${minute}:00.000Z`;
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) continue;
    displayVars.set(field[0], TITLE_DATE_TIME_FORMAT.format(date));
  }
  return displayVars;
}

function normalizeSingleSideSpec(specName: string | undefined, fallback: string, vars: Map<string, string>): string {
  if (!specName) return fallback;
  const withoutPrefix = specName.replace(/^template:/i, '').trim();
  const interpolated = interpolateTemplateVars(withoutPrefix, vars);
  const sanitized = sanitizePredictionDisplayText(interpolated, fallback);
  if (/^(yes|long|no|short)$/i.test(sanitized)) {
    return sanitized.charAt(0).toUpperCase() + sanitized.slice(1).toLowerCase();
  }
  return sanitized;
}

/** Extracts numeric `scalarPrice` range bounds when declared in pipe metadata. */
export function extractScalarBounds(vars: Map<string, string>): PredictionScalarBounds | undefined {
  const cls = (vars.get('class') ?? vars.get('type') ?? '').toLowerCase();
  const lowRaw = vars.get('low') ?? vars.get('min') ?? vars.get('floor');
  const highRaw = vars.get('high') ?? vars.get('max') ?? vars.get('cap');
  const low = lowRaw !== undefined ? Number(lowRaw) : Number.NaN;
  const high = highRaw !== undefined ? Number(highRaw) : Number.NaN;
  if (Number.isFinite(low) && Number.isFinite(high) && high > low && (cls.includes('scalar') || cls === '')) {
    return {
      isScalar: true,
      low,
      high,
      unit: vars.get('unit')
    };
  }
  return undefined;
}

export function classifyPredictionCategory(text: string, vars?: Map<string, string>): PredictionCategory {
  const explicit = (vars?.get('category') ?? vars?.get('cat') ?? '').toLowerCase();
  if (explicit === 'sports' || explicit === 'crypto' || explicit === 'macro') {
    return explicit;
  }
  const lc = text.toLowerCase();
  if (/\b(btc|bitcoin|eth|ethereum|sol|solana|miden|xrp|doge|crypto|token|hype|defi|altcoin)\b/.test(lc)) {
    return 'crypto';
  }
  if (
    /\b(fed|fomc|cpi|gdp|inflation|rate|rates|cut|hike|payroll|treasury|election|senate|house|president|macro)\b/.test(
      lc
    )
  ) {
    return 'macro';
  }
  if (
    /\b(nba|nfl|mlb|nhl|fifa|uefa|epl|premier league|ufc|f1|tennis|open|cup|championship|playoffs|finals|match|vs\.?)\b/.test(
      lc
    )
  ) {
    return 'sports';
  }
  return 'other';
}

interface ResolvedTemplateTitleParts {
  vars: Map<string, string>;
  templateName?: string;
  matchedTemplate?: RawHip4OutcomeTemplate;
  title?: string;
  rawTitle?: string;
}

function resolveTemplateTitleParts(
  rawName: string | undefined,
  rawDescription: string | undefined,
  templates: RawHip4OutcomeTemplate[]
): ResolvedTemplateTitleParts {
  const safeName = rawName ?? '';
  const vars = parsePipeVariables(rawDescription);
  const nameTemplateMatch = safeName.match(/^template:([^\s|]+)/i);
  const templateName = vars.get('template') ?? nameTemplateMatch?.[1];
  const templateLc = templateName?.toLowerCase();
  const matchedTemplate = templateLc
    ? templates.find(t => t.id?.toLowerCase() === templateLc || t.name?.toLowerCase() === templateLc)
    : undefined;

  const templateTitle =
    matchedTemplate?.title || matchedTemplate?.question || (matchedTemplate?.id && matchedTemplate.name);
  const rawCandidate =
    (templateTitle && interpolateTemplateVars(templateTitle, vars)) ||
    vars.get('question') ||
    vars.get('title') ||
    interpolateTemplateVars(safeName, vars);

  const rawLooksOpaque =
    !rawCandidate ||
    /^template:/i.test(rawCandidate) ||
    /^#\d+$/.test(rawCandidate.trim()) ||
    Boolean(templateName && rawCandidate.trim().toLowerCase() === templateName.toLowerCase());
  const rawTitle = rawLooksOpaque ? undefined : sanitizePredictionDisplayText(rawCandidate, '') || undefined;
  const title =
    rawTitle && templateTitle
      ? sanitizePredictionDisplayText(
          interpolateTemplateVars(templateTitle, titleVariables(vars, matchedTemplate?.keywords)),
          rawTitle
        )
      : rawTitle;

  return {
    vars,
    templateName,
    matchedTemplate,
    title,
    rawTitle
  };
}

/**
 * Resolves a HIP-4 question group title without consulting outcome-keyed `cachedTitles`
 * or synthesizing `Market #<id>` fallbacks when question metadata is opaque or missing.
 */
export function resolveHip4QuestionTitle(
  raw: { name?: string; description?: string },
  templates: RawHip4OutcomeTemplate[] = []
): string | undefined {
  return resolveTemplateTitleParts(raw.name, raw.description, templates).title;
}

export function resolveHip4OutcomeCopy(
  raw: RawHip4OutcomeMetaEntry,
  templates: RawHip4OutcomeTemplate[] = [],
  cachedTitles?: Record<string, CachedOutcomeTitleEntry>
): ResolvedOutcomeCopy {
  const {
    vars,
    templateName,
    matchedTemplate,
    title: resolvedTitle,
    rawTitle
  } = resolveTemplateTitleParts(raw.name, raw.description, templates);

  const fallbackTitle = `Market #${raw.outcome}`;
  const cached = cachedTitles?.[String(raw.outcome)];
  const title = resolvedTitle ?? cached?.title ?? fallbackTitle;

  const shortCandidate =
    vars.get('shortName') ??
    vars.get('shortTitle') ??
    vars.get('label') ??
    vars.get('option') ??
    vars.get('participant') ??
    (/^template:/i.test(raw.name) || (templateName && raw.name.trim().toLowerCase() === templateName.toLowerCase())
      ? undefined
      : raw.name);
  const fallbackShortLabel = cached && cached.shortLabel !== cached.title ? cached.shortLabel : title;
  const shortLabel = shortCandidate
    ? sanitizePredictionDisplayText(shortCandidate, fallbackShortLabel)
    : fallbackShortLabel;

  const rawDesc =
    (matchedTemplate?.description && interpolateTemplateVars(matchedTemplate.description, vars)) ||
    vars.get('summary') ||
    vars.get('details') ||
    raw.description;
  const description = sanitizePredictionDisplayText(rawDesc, rawTitle ?? cached?.title ?? fallbackTitle);

  const sideA = normalizeSingleSideSpec(
    raw.sideSpecs?.[0]?.name ?? matchedTemplate?.role?.standaloneOutcome?.sideNames?.[0],
    'Yes',
    vars
  );
  const sideB = normalizeSingleSideSpec(
    raw.sideSpecs?.[1]?.name ?? matchedTemplate?.role?.standaloneOutcome?.sideNames?.[1],
    'No',
    vars
  );
  const scalarBounds = extractScalarBounds(vars) ?? cached?.scalarBounds;
  const metaSuffixMatch = matchedTemplate?.description?.match(/metadata=(.+)$/i);
  const categoryVars = metaSuffixMatch ? new Map([...parsePipeVariables(metaSuffixMatch[1]), ...vars]) : vars;
  const category = classifyPredictionCategory(`${title} ${description} ${raw.name}`, categoryVars);

  return {
    outcomeId: raw.outcome,
    title,
    shortLabel,
    description,
    category,
    sideLabels: [sideA, sideB],
    sideShortLabels: [sideA, sideB],
    scalarBounds
  };
}

export function buildOutcomeTitleCacheKey(scope?: string): string {
  const normalized = scope?.trim().toLowerCase();
  return normalized ? `${PREDICTIONS_TITLE_CACHE_STORAGE_KEY}:${normalized}` : PREDICTIONS_TITLE_CACHE_STORAGE_KEY;
}

export async function readCachedOutcomeTitles(
  storage: StorageProvider = getStorageProvider(),
  scope?: string
): Promise<Record<string, CachedOutcomeTitleEntry>> {
  const cacheKey = buildOutcomeTitleCacheKey(scope);
  try {
    const res = await storage.get([cacheKey]);
    const data = res?.[cacheKey];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, CachedOutcomeTitleEntry>;
    }
  } catch {
    // Ignore storage read failure
  }
  return {};
}

export async function writeCachedOutcomeTitles(
  updates: Record<string, CachedOutcomeTitleEntry>,
  storage: StorageProvider = getStorageProvider(),
  scope?: string
): Promise<void> {
  if (Object.keys(updates).length === 0) return;
  const cacheKey = buildOutcomeTitleCacheKey(scope);
  try {
    const existing = await readCachedOutcomeTitles(storage, scope);
    const merged: Record<string, CachedOutcomeTitleEntry> = { ...existing, ...updates };
    // Cap persisted title cache to newest 400 entries to bound storage size.
    const keys = Object.keys(merged);
    if (keys.length > 400) {
      keys.sort((a, b) => (merged[b]?.updatedAt ?? 0) - (merged[a]?.updatedAt ?? 0));
      const trimmed: Record<string, CachedOutcomeTitleEntry> = {};
      for (const k of keys.slice(0, 400)) {
        trimmed[k] = merged[k]!;
      }
      await storage.set({ [cacheKey]: trimmed });
      return;
    }
    await storage.set({ [cacheKey]: merged });
  } catch {
    // Ignore storage write failure in restricted contexts
  }
}

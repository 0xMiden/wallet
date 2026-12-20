import React, { useId, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useGuardianSignatureSchemeStatus } from 'app/hooks/useGuardianSignatureSchemeStatus';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import ecdsaArt from 'app/illustrations/ecdsa.webp';
import falconArt from 'app/illustrations/falcon.webp';
import { usePageActive } from 'app/layouts/page-active';
import { Button, ButtonVariant } from 'components/ui/Button';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { InfoHint } from 'components/ui/InfoHint';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { requestSWTransactionProcessing } from 'lib/miden/activity';
import { switchGuardianSignatureScheme } from 'lib/miden/front/client';
import { hapticLight } from 'lib/mobile/haptics';
import { usePauseParentEdgeSwipe } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isExtension } from 'lib/platform';
import type { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

type Scheme = 'ecdsa' | 'falcon';
const schemeLabel = { ecdsa: 'ECDSA', falcon: 'Falcon', sphincs: 'SPHINCS+' } as const;

const unavailableReason: Record<string, string> = {
  'unsupported-account': 'signatureSchemeGuardianRequired',
  'guardian-unqualified': 'signatureSchemeGuardianUnqualified',
  'account-not-ready': 'signatureSchemeAccountNotReady',
  'multiple-devices': 'signatureSchemeMultipleDevices',
  'insufficient-fee': 'signatureSchemeInsufficientFee'
};

function openRotation(id: string) {
  navigate(`/generating-transaction-full/${encodeURIComponent(id)}`);
}

type Wash = 'blue' | 'purple' | 'green';
const WASHES: readonly Wash[] = ['blue', 'purple', 'green'];

/**
 * The Falcon card's watercolour: pools of a lighter and a deeper shade of one pastel, pushed out of
 * round by a noise field and softened, with a darker rim where a wash dries, over the base colour.
 */
function WatercolourWash({ wash }: { wash: Wash }) {
  const id = useId().replace(/:/g, '');
  const color = (shade: '' | '-light' | '-deep') => `var(--scheme-wash-${wash}${shade})`;
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 size-full"
      viewBox="0 0 340 176"
      preserveAspectRatio="none"
      style={{ backgroundColor: color('') }}
    >
      <defs>
        <filter id={`${id}-pool`} x="-20%" y="-20%" width="140%" height="140%">
          <feTurbulence type="fractalNoise" baseFrequency="0.012" numOctaves={3} seed={3} result="noise" />
          <feDisplacementMap in="SourceGraphic" in2="noise" scale={46} xChannelSelector="R" yChannelSelector="G" />
          <feGaussianBlur stdDeviation={5} />
        </filter>
        <filter id={`${id}-rim`} x="-20%" y="-20%" width="140%" height="140%">
          <feTurbulence type="fractalNoise" baseFrequency="0.02" numOctaves={2} seed={1} result="noise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="noise"
            scale={30}
            xChannelSelector="R"
            yChannelSelector="G"
            result="shape"
          />
          <feMorphology in="shape" operator="erode" radius={2} result="inner" />
          <feComposite in="shape" in2="inner" operator="out" />
          <feGaussianBlur stdDeviation={1.2} />
        </filter>
      </defs>
      <g filter={`url(#${id}-pool)`} opacity={0.85}>
        <ellipse cx="250" cy="95" rx="120" ry="80" fill={color('-light')} />
        <ellipse cx="60" cy="30" rx="110" ry="60" fill={color('-deep')} opacity={0.45} />
        <ellipse cx="120" cy="170" rx="140" ry="50" fill={color('-deep')} opacity={0.35} />
      </g>
      <g filter={`url(#${id}-rim)`} opacity={0.5}>
        <ellipse cx="250" cy="95" rx="120" ry="80" fill={color('-deep')} />
        <ellipse cx="60" cy="30" rx="110" ry="60" fill={color('-deep')} />
      </g>
    </svg>
  );
}

interface SchemeRadioProps {
  value: Scheme | 'sphincs';
  label: string;
  description: string;
  name: string;
  art?: string;
  current?: boolean;
  checked?: boolean;
  disabled?: boolean;
  onChange?: () => void;
}

function SchemeRadio({ value, label, description, name, art, current, checked, disabled, onChange }: SchemeRadioProps) {
  const labelId = useId();
  const descriptionId = useId();
  const currentId = useId();
  const { t } = useTranslation();
  const featured = value === 'falcon';
  const illustrated = value !== 'sphincs';
  // A new pastel each time the picker opens; it holds while the picker is open.
  const [wash] = useState<Wash>(() => WASHES[Math.floor(Math.random() * WASHES.length)] ?? 'blue');
  return (
    <label
      className={cn(
        'relative isolate flex min-w-0 items-center gap-2.5 overflow-hidden rounded-2xl border border-hairline',
        'focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-tint-ink',
        disabled ? 'cursor-default' : 'cursor-pointer',
        illustrated
          ? cn('min-h-44 items-start rounded-3xl px-4 py-5', featured ? 'text-scheme-wash-ink' : 'bg-page text-ink')
          : 'min-h-16 bg-fill px-3 py-3 text-muted',
        checked &&
          'after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:ring-2 after:ring-inset after:ring-accent-primary'
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked ?? false}
        disabled={disabled}
        onChange={onChange}
        className="sr-only"
        aria-labelledby={value === 'sphincs' ? `${labelId} ${descriptionId}` : labelId}
        aria-describedby={value === 'sphincs' ? undefined : current ? `${descriptionId} ${currentId}` : descriptionId}
      />
      {featured && <WatercolourWash wash={wash} />}
      {art && (
        <img
          className={cn(
            'pointer-events-none absolute z-0 object-contain',
            featured
              ? 'top-1/2 -right-3 h-[118%] w-[64%] -translate-y-1/2'
              : '-right-2 -bottom-1.5 h-[101%] w-[57%] object-right-bottom min-[390px]:w-[62%]'
          )}
          src={art}
          alt=""
        />
      )}
      <span className={illustrated ? 'relative z-10 flex w-[57%] min-w-0 flex-col items-start gap-1' : 'min-w-0'}>
        {featured && (
          <span className="rounded-md bg-pure-white/55 px-2 py-1 text-tag font-bold">
            {t('signatureSchemePostQuantum')}
          </span>
        )}
        <span
          className={cn(
            'flex flex-wrap items-center gap-1.5 font-extrabold',
            illustrated ? 'font-heading text-4xl leading-none tracking-tight' : 'text-row-title'
          )}
        >
          <span id={labelId}>{label}</span>
          {current && (
            <span
              id={currentId}
              className={cn(
                'rounded-md px-1.5 py-0.5 text-tag',
                featured ? 'bg-pure-white/55' : 'bg-accent-tint text-accent-tint-ink'
              )}
            >
              {t('current')}
            </span>
          )}
          {value === 'sphincs' && (
            <span id={descriptionId} className="font-sans text-caption font-medium">
              {description}
            </span>
          )}
        </span>
        {value !== 'sphincs' && (
          <span
            id={descriptionId}
            className={cn('mt-1 block text-caption font-semibold', featured ? 'text-scheme-wash-ink' : 'text-muted')}
          >
            {description}
          </span>
        )}
      </span>
      <span
        aria-hidden="true"
        className={cn(
          'grid size-5 shrink-0 place-items-center rounded-full border',
          illustrated ? 'absolute top-3.5 right-3.5 z-10' : 'ml-auto',
          featured ? 'border-scheme-wash-ink' : 'border-muted',
          disabled && !checked && 'opacity-55'
        )}
      >
        {checked && <span className="size-2.5 rounded-full bg-accent-primary" />}
      </span>
    </label>
  );
}

function CryptographyFlow({ account }: { account: WalletAccount | null }) {
  const { t } = useTranslation();
  const [refresh, setRefresh] = useState(0);
  const active = usePageActive();
  const { status, loading, failed } = useGuardianSignatureSchemeStatus(account, active, refresh);
  const name = useId();
  const [choosing, setChoosing] = useState(false);
  const [choice, choose] = useState<Scheme | null>(null);
  const [review, setReview] = useState<{ token: string; fee: string; scheme: Scheme }>();
  // The switch pays its fee in the network's native fee token.
  const feeFaucetId = useNativeFeeFaucetId();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(false);
  const submittingRef = useRef(false);
  const selection = choice ?? status?.scheme;
  const target = status?.scheme === 'ecdsa' ? 'falcon' : status?.scheme === 'falcon' ? 'ecdsa' : null;
  const canSwitch =
    status &&
    target !== null &&
    !status.pending &&
    status.eligibility.canSwitch &&
    !!status.reviewToken &&
    status.feeMaximum !== undefined;
  const reviewCurrent = !!review && canSwitch && target === review.scheme && status?.reviewToken === review.token;

  function cancel() {
    setChoosing(false);
    choose(null);
    setReview(undefined);
    setError(false);
  }

  function closeReview() {
    if (submittingRef.current) return;
    if (error || !reviewCurrent) cancel();
    else setReview(undefined);
  }

  usePauseParentEdgeSwipe(choosing || submitting);

  useMobileBackHandler(() => {
    if (submittingRef.current) return true;
    if (!choosing) return false;
    if (review) closeReview();
    else cancel();
    return true;
  }, [choosing, review, error, reviewCurrent]);

  function reviewSwitch() {
    if (!target || choice !== target || !canSwitch || !status?.reviewToken || status.feeMaximum === undefined) return;
    setReview({ token: status.reviewToken, fee: status.feeMaximum, scheme: target });
  }

  async function confirmSwitch() {
    if (!account || !reviewCurrent || !review || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(false);
    try {
      const id = await switchGuardianSignatureScheme(account.publicKey, review.token);
      if (isExtension()) requestSWTransactionProcessing();
      if (useWalletStore.getState().currentAccount?.publicKey === account.publicKey) openRotation(id);
    } catch {
      setError(true);
      setRefresh(value => value + 1);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (review) {
    return (
      <SubPageLayout
        title={t(review.scheme === 'ecdsa' ? 'signatureSchemeReviewEcdsaTitle' : 'signatureSchemeReviewTitle')}
        key="review"
        focusTitleOnMount
        onBack={closeReview}
        backDisabled={submitting}
        data-testid="signature-scheme-review"
        footer={
          <Button
            type="button"
            onClick={confirmSwitch}
            isLoading={submitting}
            disabled={!reviewCurrent || submitting}
            data-testid="signature-scheme-confirm"
          >
            {t('signatureSchemeConfirm')}
          </Button>
        }
      >
        <p className="text-title-page font-semibold tracking-[-0.01em] text-muted">
          {t(review.scheme === 'ecdsa' ? 'signatureSchemeReviewEcdsaDescription' : 'signatureSchemeReviewDescription')}
        </p>
        <DetailCard face="heading" className="-mt-2">
          <DetailRow label={t('signatureSchemeEverydayKey')}>{schemeLabel[review.scheme]}</DetailRow>
          <DetailRow label={t('signatureSchemeRecoveryKey')}>{schemeLabel[review.scheme]}</DetailRow>
          <DetailRow label={t('signatureSchemeGuardianAcknowledgement')}>{schemeLabel.ecdsa}</DetailRow>
          <DetailRow label={t('address')} stacked>
            <span className="break-all select-text">{account?.publicKey}</span>
          </DetailRow>
          <DetailRow
            label={t('signatureSchemeFeeMaximum')}
            token={feeFaucetId ? { faucetId: feeFaucetId } : undefined}
            data-testid="signature-scheme-fee-maximum"
          >
            {review.fee}
          </DetailRow>
        </DetailCard>
        {!submitting && (error || !reviewCurrent) && (
          <p role="status" className="text-body-sm text-muted">
            {t(error ? 'signatureSchemeStartFailed' : 'signatureSchemeReviewExpired')}
          </p>
        )}
      </SubPageLayout>
    );
  }

  if (choosing) {
    return (
      <SubPageLayout
        title={t('signatureSchemeLabel')}
        key="picker"
        focusTitleOnMount
        onBack={cancel}
        data-testid="signature-scheme-picker"
        footerLayout="stack"
        footer={
          <>
            <p className="text-center text-caption text-muted">{t('signatureSchemeGuardianScope')}</p>
            <Button
              type="button"
              onClick={reviewSwitch}
              disabled={choice !== target || !canSwitch}
              data-testid="signature-scheme-review-button"
            >
              {t('signatureSchemeReview')}
            </Button>
          </>
        }
      >
        <p className="text-title-page font-semibold tracking-[-0.01em] text-muted">
          {t('signatureSchemePickerDescription')}
        </p>
        <fieldset className="-mt-2 grid min-w-0 grid-rows-[1fr_1fr_auto] gap-2.5">
          <legend className="sr-only">{t('signatureSchemeLabel')}</legend>
          <SchemeRadio
            value="falcon"
            label={schemeLabel.falcon}
            name={name}
            art={falconArt}
            description={t('signatureSchemeFalconDescription')}
            current={status?.scheme === 'falcon' && !status.pending}
            checked={selection === 'falcon'}
            disabled={!canSwitch && status?.scheme !== 'falcon'}
            onChange={() => {
              hapticLight();
              choose('falcon');
            }}
          />
          <SchemeRadio
            value="ecdsa"
            label={schemeLabel.ecdsa}
            name={name}
            art={ecdsaArt}
            description={t('signatureSchemeEcdsaDescription')}
            current={status?.scheme === 'ecdsa' && !status.pending}
            checked={selection === 'ecdsa'}
            disabled={!canSwitch && status?.scheme !== 'ecdsa'}
            onChange={() => {
              hapticLight();
              choose('ecdsa');
            }}
          />
          <SchemeRadio
            value="sphincs"
            label={schemeLabel.sphincs}
            name={name}
            description={t('signatureSchemeComingSoon')}
            disabled
          />
        </fieldset>
      </SubPageLayout>
    );
  }

  const pendingId = status?.pending ? status.pendingTransactionId : undefined;
  const confirmed = !status?.pending && status?.scheme;
  const reason = status?.eligibility.reason;
  const unavailable =
    (reason && unavailableReason[reason]) ||
    (account?.type === WalletType.Guardian ? 'signatureSchemeUnavailable' : 'signatureSchemeGuardianRequired');

  return (
    <SubPageLayout
      key="cryptography"
      data-testid="cryptography"
      footer={
        <Button
          type="button"
          variant={ButtonVariant.Primary}
          onClick={() => {
            if (pendingId) openRotation(pendingId);
            else setChoosing(true);
          }}
          disabled={!canSwitch && confirmed !== 'falcon' && !pendingId}
          data-testid="signature-scheme-open"
        >
          {t(pendingId ? 'signatureSchemeViewProgress' : 'signatureSchemeSwitch')}
        </Button>
      }
    >
      {/* One statement in the middle of the page: the scheme the keys sign with, large, under its
          art. What a signature scheme is sits behind the (i), so the page itself only says which. */}
      <section className="flex flex-col items-center pt-7 text-center">
        {confirmed && (
          <img className="mb-4.5 h-38 w-52 object-contain" src={confirmed === 'falcon' ? falconArt : ecdsaArt} alt="" />
        )}
        <div className="flex items-center gap-1">
          <h2 className="text-row-title text-muted">{t('signatureSchemeLabel')}</h2>
          <InfoHint label={t('moreInfoAbout', { label: t('signatureSchemeLabel') })}>
            {t('signatureSchemeExplainer')}
          </InfoHint>
        </div>
        {confirmed && (
          <p
            className="mt-1.5 font-heading text-4xl leading-none font-extrabold tracking-tight text-ink"
            data-testid="signature-scheme-current"
          >
            {schemeLabel[confirmed]}
          </p>
        )}
        {confirmed && (
          <p className="mt-3 max-w-70 text-body text-muted">
            {t(confirmed === 'falcon' ? 'signatureSchemeFalconDescription' : 'signatureSchemeEcdsaDescription')}
          </p>
        )}
        {status?.pending && (
          <p role="status" className="mt-3 max-w-70 text-body-sm text-muted">
            {t('signatureSchemePending')}
          </p>
        )}
        {loading && (
          <p role="status" className="mt-3 max-w-70 text-body-sm text-muted">
            {t('signatureSchemeChecking')}
          </p>
        )}
        {(failed || status?.quoteFailed) && (
          <Button
            type="button"
            size="sm"
            variant={ButtonVariant.Ghost}
            className="mt-3"
            onClick={() => setRefresh(value => value + 1)}
          >
            {t('tryAgain')}
          </Button>
        )}
        {!loading && !failed && !status?.quoteFailed && !status?.pending && !canSwitch && (
          <p className="mt-3 max-w-70 text-body-sm text-muted">{t(unavailable)}</p>
        )}
      </section>
    </SubPageLayout>
  );
}

export default function CryptographySettings() {
  const account = useWalletStore(state => state.currentAccount);
  return <CryptographyFlow key={account?.publicKey ?? ''} account={account} />;
}

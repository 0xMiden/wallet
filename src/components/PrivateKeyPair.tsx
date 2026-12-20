import React, { useEffect, useRef, useState } from 'react';

import QRCodeStyling from 'qr-code-styling';
import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { MaskedSecretBox } from 'components/ui/SeedPhraseGrid';
import {
  encodePrivateKeyPair,
  FALCON_HOT_KEY_RAW_HEX_LEN,
  parsePrivateKeyPair
} from 'lib/miden/guardian/private-key-pair';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { handleSecretCopyEvent, selectedFieldText } from 'lib/ui/secret-clipboard';

/** Kept separate from address QR encoding: no prefix or plaintext DOM attribute. */
export function PrivateKeyPair({ payload, masked = false }: { payload: string; masked?: boolean }) {
  const { t } = useTranslation();
  const [textMode, setTextMode] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const pair = parsePrivateKeyPair(payload);
  const falconQrData =
    pair && pair.hotPrivateKey.length >= FALCON_HOT_KEY_RAW_HEX_LEN
      ? encodePrivateKeyPair(pair).toUpperCase()
      : undefined;
  useUserVisibleError(pair ? null : 'importHotKeyInvalid', 'inline');

  useEffect(() => {
    const container = containerRef.current;
    if (!container || textMode || masked) return;
    const qr = new QRCodeStyling({
      type: 'canvas',
      width: 260,
      height: 260,
      margin: 12,
      data: falconQrData ?? payload,
      qrOptions: { errorCorrectionLevel: 'M', ...(falconQrData && { mode: 'Alphanumeric' }) },
      dotsOptions: { color: '#000000' },
      backgroundOptions: { color: '#ffffff' }
    });
    qr.append(container);
    return () => {
      container.replaceChildren();
    };
  }, [falconQrData, payload, textMode, masked]);

  if (!pair) return <p role="alert">{t('importHotKeyInvalid')}</p>;
  const fields = [
    { id: 'midenHotPrivateKey', label: t('midenHotPrivateKey'), value: pair.hotPrivateKey },
    { id: 'evmPrivateKey', label: t('evmPrivateKey'), value: pair.evmPrivateKey }
  ];
  return (
    <div className="flex flex-1 min-h-0 overflow-y-auto flex-col items-center gap-6 pt-6">
      <p className="text-sm text-text-secondary-token">{t('privateKeyPairWarning')}</p>
      {masked ? (
        // The keys and the QR are left out of the DOM entirely, as the masked recovery phrase is.
        <MaskedSecretBox label={t('privateKeyHidden')} className="h-[260px]" />
      ) : textMode ? (
        <div key="text" className="flex w-full flex-col gap-4">
          {fields.map(field => (
            <div key={field.id} className="flex flex-col gap-2">
              <label htmlFor={field.id} className="text-sm text-text-primary-token">
                {field.label}
              </label>
              <textarea
                id={field.id}
                readOnly
                value={field.value}
                rows={3}
                spellCheck={false}
                onCopy={e => handleSecretCopyEvent(e.nativeEvent, selectedFieldText(e.currentTarget))}
                className="w-full resize-none rounded-lg bg-fill p-3 font-sans text-sm text-text-primary-token focus-visible:outline focus-visible:outline-2"
              />
            </div>
          ))}
        </div>
      ) : (
        <div
          key="qr"
          ref={containerRef}
          role="img"
          aria-label={t('privateKeyPairQr')}
          className="bg-pure-white rounded-lg"
        />
      )}
      {!masked && (
        <Button
          variant={ButtonVariant.Secondary}
          className="mt-auto w-full mb-6"
          title={t(textMode ? 'showQrCode' : 'showPrivateKeyText')}
          onClick={() => setTextMode(value => !value)}
        />
      )}
    </div>
  );
}

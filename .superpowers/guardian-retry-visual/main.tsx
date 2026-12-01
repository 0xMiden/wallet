import React, { useState } from 'react';

import { MotionConfig } from 'framer-motion';
import { createRoot } from 'react-dom/client';

import i18n from '../../src/i18n';
import { setDocumentGuardians } from '../../src/lib/miden-chain/guardian-registry';
import { MIDEN_NETWORK_NAME } from '../../src/lib/miden-chain/networks-config';
import '../../src/main.css';
import { ImportRecoveryMethodScreen } from '../../src/screens/onboarding/import-wallet-flow/ImportRecoveryMethod';
import { GuardianProbeState, WalletType } from '../../src/screens/onboarding/types';

const operators = [
  {
    id: 'open-zeppelin',
    name: 'OpenZeppelin fixture',
    location: 'US East',
    operatedBy: 'Fixture',
    endpoint: 'https://default-guardian.example'
  },
  {
    id: 'gateway',
    name: 'Gateway fixture',
    location: 'EU North',
    operatedBy: 'Fixture',
    endpoint: 'https://attempted-guardian.example'
  }
];

setDocumentGuardians(MIDEN_NETWORK_NAME.TESTNET, operators);
const noMatch: GuardianProbeState = {
  status: 'done',
  result: { matches: [], failures: [], probedEndpoints: operators.map(operator => operator.endpoint) }
};

function RecoveryFixture() {
  const [attemptedEndpoint, setAttemptedEndpoint] = useState<string>();
  const retry = attemptedEndpoint !== undefined;

  return (
    <ImportRecoveryMethodScreen
      key={retry ? 'retry' : 'initial'}
      network={MIDEN_NETWORK_NAME.TESTNET}
      failedGuardianEndpoint={attemptedEndpoint}
      error={retry ? i18n.t('guardianAccountNotFound') : undefined}
      errorId={retry ? 'guardianAccountNotFound' : undefined}
      probe={retry ? noMatch : { status: 'idle' }}
      onSubmit={({ walletType, guardianEndpoint }) => {
        if (walletType !== WalletType.Guardian || !guardianEndpoint) {
          throw new Error('Expected a Guardian endpoint from the fixture selection');
        }
        setAttemptedEndpoint(guardianEndpoint);
      }}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <MotionConfig reducedMotion="always">
    <RecoveryFixture />
  </MotionConfig>
);

import React from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import { Icon, IconName } from 'app/icons/v2';
import { BottomNav } from 'components/ui/BottomNav';
import { SegmentedControl } from 'components/ui/SegmentedControl';
import '../../../src/i18n';
import '../../../src/main.css';
import { EvmBridgeDepositReview } from '../../../src/app/templates/EvmConnectModal/EvmBridgeDepositReview';

const TransactionFixture = React.lazy(() =>
  import('./transaction-fixture')
    .then(module => ({ default: module.TransactionFixture }))
    .catch(error => {
      console.error('Transaction fixture import failed:', String(error), JSON.stringify(error, Object.getOwnPropertyNames(error ?? {})));
      throw error;
    })
);

function BridgeReviewFixture({ kind }: { kind: string }) {
  const existing = kind === 'existing';
  const slow = kind === 'slow';
  const executor = kind === 'executor';
  return (
    <EvmBridgeDepositReview
      amount={slow ? '0.05' : executor ? '10' : '10.6512'}
      symbol={slow ? 'ETH' : 'USDC'}
      route={slow ? 'agglayer' : executor ? 'usdcx' : 'epoch'}
      outputAmount={slow ? '0.05' : '10'}
      fee={executor ? '0.006' : undefined}
      networkName="Sepolia"
      networkId="sepolia"
      destinationName="Main account"
      sourceChainId={11155111}
      extensionId="abcdefghijklmnopabcdefghijklmnop"
      promptAmount={slow ? '0.05' : executor ? '10' : '10.6512'}
      promptContract={
        slow
          ? '0x1111111111111111111111111111111111111111'
          : executor
            ? '0x2222222222222222222222222222222222222222'
            : '0x00000000000000171ede64904551eeDF3C6C9788'
      }
      nativeSource={slow}
      usdcxExecutor={executor}
      epochResourceLockRequired={!existing}
      epochQuoteTransactions={
        existing
          ? [
              {
                chainId: 11155111,
                target: '0x3333333333333333333333333333333333333333',
                value: '0',
                callData: '0x12345678'
              }
            ]
          : []
      }
      canConfirm
      onConfirm={() => undefined}
      onBack={() => undefined}
    />
  );
}

function NavigationFixture({ surface }: { surface: 'home' | 'receive' }) {
  return (
    <main className="bg-app-bg px-4 py-6 text-ink">
      <h1 className="mb-3 text-lg font-semibold">{surface === 'home' ? 'Home' : 'Receive'}</h1>
      {surface === 'home' ? (
        <footer className="flex justify-center">
          <BottomNav
            activeId="home"
            presentation="expanded"
            onChange={() => undefined}
            items={[
              { id: 'home', label: 'Home', icon: <Icon name={IconName.Home} fill="currentColor" /> },
              { id: 'explore', label: 'Explore', icon: <Icon name={IconName.Explore} /> },
              {
                id: 'activity',
                label: 'Activity',
                icon: <Icon name={IconName.Activity} />,
                unread: { label: 'Unread' }
              },
              { id: 'me', label: 'Profile', icon: <Icon name={IconName.User} fill="currentColor" /> }
            ]}
          />
        </footer>
      ) : (
        <SegmentedControl
          items={[
            { id: 'miden', label: 'Miden' },
            { id: 'near-intents', label: 'Near Intents', badge: 'BETA', ring: 'rainbow' }
          ]}
          value="miden"
          onChange={() => undefined}
          accent="receive"
          layout="fill"
          size="md"
          aria-label="Receive method"
        />
      )}
    </main>
  );
}

function App() {
  const params = new URLSearchParams(location.search);
  const navigation = params.get('navigation');
  if (navigation === 'home' || navigation === 'receive') return <NavigationFixture surface={navigation} />;
  if (params.has('tx')) {
    return (
      <TransactionFixture
        surface={params.get('tx') === 'asset' ? 'asset' : 'modal'}
        variant={params.has('partial') ? 'partial' : 'main'}
      />
    );
  }
  const bridge = params.get('bridge');
  if (bridge) return <BridgeReviewFixture kind={bridge} />;
  return null;
}

createRoot(document.getElementById('root')!).render(
  <MotionConfig reducedMotion="user">
    <React.Suspense fallback={null}>
      <App />
    </React.Suspense>
  </MotionConfig>
);

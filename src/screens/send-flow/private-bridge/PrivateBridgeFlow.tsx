import React, { useMemo, useState } from 'react';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useNowSec } from 'app/hooks/useNowSec';
import { usePageActive } from 'app/layouts/page-active';
import { networkLogo } from 'components/network-logo';
import { useAccount } from 'lib/miden/front';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { canBridgePrivately } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPrivateBridgeConfig } from 'lib/remote-config/values';
import { createPersistedSetting } from 'lib/settings/persisted-setting';
import { isUsdcxWithdrawalAvailable } from 'lib/usdcx/withdrawal';
import { Redirect, useLocation } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { usdcxBridgeNetworks } from '../bridge-networks';
import { PrivateBridgeStory } from './PrivateBridgeStory';
import { type PrivateBridgeDestination, PrivateBridgeSubmit } from './PrivateBridgeSubmit';
import { PrivateBridgeWaitStep } from './PrivateBridgeWaitStep';

/** One day: after it, the crowd of the network grows slowly. */
const DEFAULT_HOURS = 24;

/** The story opens by itself one time on each device. Later, the wait step opens it again. */
const storySetting = createPersistedSetting('private_bridge_story', ['new', 'seen'], 'new');

type Step = 'story' | 'wait' | 'review';

/** The values that the route step gives in the address of the page. */
function useDestination(): (PrivateBridgeDestination & { amount: string }) | undefined {
  const { search } = useLocation();
  return useMemo(() => {
    const params = new URLSearchParams(search);
    const network = usdcxBridgeNetworks().find(({ id }) => id === params.get('network'));
    const [amount, recipient, tokenId] = [params.get('amount'), params.get('to'), params.get('tokenId')];
    if (!network || !amount || !recipient || !tokenId) return undefined;
    return { amount, recipient, tokenId, networkId: network.id, networkName: network.name, chainId: network.chainId };
  }, [search]);
}

/** `/send/private`: the story, the wait and the review of a private bridge. The route step of Send opens it. */
export const PrivateBridgeFlow: React.FC = () => {
  const destination = useDestination();
  const account = useAccount();
  const config = selectPrivateBridgeConfig(useBridgeConfigSnapshot());
  // The page also opens from its address, so it checks again what the route step checked.
  if (
    !destination ||
    !config ||
    !canBridgePrivately(account) ||
    !isUsdcxWithdrawalAvailable(destination.tokenId, destination.chainId)
  ) {
    return <Redirect to="/send" />;
  }
  // The values of one account must not stay on the page of another one.
  return <Steps key={account.publicKey} destination={destination} crowd={config.crowd} />;
};

const Steps: React.FC<{
  destination: PrivateBridgeDestination & { amount: string };
  crowd: readonly PrivateBridgeCrowdPoint[];
}> = ({ destination, crowd }) => {
  const leave = useBackWithFallback('/send');
  const now = useNowSec(usePageActive()) * 1000;
  const [firstVisit] = useState(() => storySetting.get() === 'new');
  const [step, setStep] = useState<Step>(firstVisit ? 'story' : 'wait');
  const [storyDone, setStoryDone] = useState(!firstVisit);
  // The handle moves by itself only when the wait step opens for the first time.
  const [intro, setIntro] = useState(firstVisit);
  const [hours, setHours] = useState(DEFAULT_HOURS);

  const back = () => {
    switch (step) {
      case 'review':
        setStep('wait');
        return;
      case 'story':
        if (storyDone) setStep('wait');
        else leave();
        return;
      case 'wait':
        leave();
    }
  };
  // The review has a handler of its own, because it can have a sheet open or a send in progress.
  useMobileBackHandler(() => {
    if (step === 'review') return false;
    back();
    return true;
  }, [step, storyDone, leave]);

  switch (step) {
    case 'story':
      return (
        <PrivateBridgeStory
          address={truncateAddress(destination.recipient, true, 6, 4, 4)}
          networkLogoUrl={networkLogo(destination.networkId)}
          onDone={() => {
            storySetting.set('seen');
            setStoryDone(true);
            setStep('wait');
          }}
        />
      );
    case 'wait':
      return (
        <PrivateBridgeWaitStep
          crowd={crowd}
          hours={hours}
          onHoursChange={setHours}
          now={now}
          intro={intro}
          onBack={back}
          onHowItWorks={() => {
            setIntro(false);
            setStep('story');
          }}
          onContinue={() => {
            setIntro(false);
            setStep('review');
          }}
        />
      );
    case 'review':
      return (
        <PrivateBridgeSubmit
          destination={destination}
          initialAmount={destination.amount}
          crowd={crowd}
          hours={hours}
          now={now}
          onBack={back}
        />
      );
  }
};

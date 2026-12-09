import React from 'react';

import { RewardsRoot } from 'screens/rewards/RewardsRoot';

export interface RewardsPageProps {
  tab?: string;
}

const Rewards: React.FC<RewardsPageProps> = ({ tab }) => <RewardsRoot initialTab={tab} />;

export default Rewards;

import React, { FC, useCallback } from 'react';

import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isIOS } from 'lib/platform';
import { navigate } from 'lib/woozie';
import ForgotPasswordInfoScreen from 'screens/onboarding/forgot-password-flow/ForgotPasswordInfo';

const ForgotPasswordInfo: FC = () => {
  const onForgotPasswordClose = useCallback(() => navigate('/unlock'), []);

  const onSignOut = useCallback(() => navigate('/forgot-password'), []);

  useMobileBackHandler(() => {
    if (!isIOS()) return false;
    onForgotPasswordClose();
    return true;
  }, [onForgotPasswordClose]);

  return <ForgotPasswordInfoScreen onClose={onForgotPasswordClose} onSignOut={onSignOut} />;
};

export default ForgotPasswordInfo;

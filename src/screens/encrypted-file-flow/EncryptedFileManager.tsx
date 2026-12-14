import React, { ChangeEvent, useCallback, useEffect } from 'react';

import { SubmitHandler, useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Navigator, NavigatorProvider, Route, useNavigator } from 'components/Navigator';
import { SubPageHeaderProvider } from 'components/ui/SubPageLayout';
import type { TextFieldElement } from 'components/ui/TextField';
import { usePauseParentEdgeSwipe } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import EncryptedWalletFileWalletPassword from 'screens/encrypted-file-flow/EncryptedWalletFileWalletPassword';

import ExportFileComplete from './ExportFileComplete';
import ExportFilePassword from './ExportFileSetNamePassword';
import { EncryptedFileAction, EncryptedFileActionId, EncryptedFileForm, EncryptedFileStep } from './types';

const ROUTES: Route[] = [
  {
    name: EncryptedFileStep.WalletPassword,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: EncryptedFileStep.ExportFilePassword,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: EncryptedFileStep.ExportFileComplete,
    animationIn: 'push',
    animationOut: 'pop'
  }
];

export interface EncryptedFileManagerProps {}

export const EncryptedFileManager: React.FC<{}> = () => {
  const { navigateTo, goBack, cardStack } = useNavigator();
  const { t } = useTranslation();

  const onClose = useBackWithFallback('/me');

  const { register, watch, handleSubmit, formState, setError, clearErrors, setValue } = useForm<EncryptedFileForm>({
    defaultValues: {
      walletPassword: '',
      filePassword: '',
      fileName: ''
    }
  });

  usePauseParentEdgeSwipe(cardStack.length > 1 || formState.isSubmitting);

  // Handle mobile back button/gesture
  useMobileBackHandler(
    source => {
      if (formState.isSubmitting) return true;
      if (cardStack.length > 1) {
        goBack(); // Go to previous step
        return true;
      }
      if (source === 'edge_swipe') return false;
      // On first step, close entire flow
      onClose();
      return true;
    },
    [cardStack.length, formState.isSubmitting, goBack, onClose]
  );

  useEffect(() => {
    register('fileName');
    register('filePassword');
    register('walletPassword');
  }, [register]);

  const fileName = watch('fileName');
  const filePassword = watch('filePassword');
  const walletPassword = watch('walletPassword');

  const onAction = useCallback(
    (action: EncryptedFileAction) => {
      switch (action.id) {
        case EncryptedFileActionId.Navigate:
          navigateTo(action.step);
          break;
        case EncryptedFileActionId.GoBack:
          goBack();
          break;
        case EncryptedFileActionId.Finish:
          onClose?.();
          break;
        case EncryptedFileActionId.SetFormValues:
          Object.entries(action.payload).forEach(([key, value]) => {
            setValue(key as keyof EncryptedFileForm, value);
          });
          break;
        default:
          break;
      }
    },
    [navigateTo, goBack, onClose, setValue]
  );

  const onSubmit: SubmitHandler<EncryptedFileForm> = useCallback(async () => {
    if (formState.isSubmitting) {
      return;
    }
    try {
      clearErrors('root');
    } catch (e: unknown) {
      const error = e as Error;
      if (error.message) {
        setError('root', { type: 'manual', message: error.message });
      }
      console.error(e);
    }
  }, [formState.isSubmitting, clearErrors, setError]);

  const goToStep = useCallback(
    (step: EncryptedFileStep) => {
      onAction({ id: EncryptedFileActionId.Navigate, step });
    },
    [onAction]
  );

  const onFileNameChange = useCallback(
    (event: ChangeEvent<TextFieldElement>) => {
      onAction({
        id: EncryptedFileActionId.SetFormValues,
        payload: { fileName: event.target.value }
      });
    },
    [onAction]
  );

  const onFilePasswordChange = useCallback(
    (event: React.ChangeEvent<TextFieldElement>) => {
      onAction({
        id: EncryptedFileActionId.SetFormValues,
        payload: { filePassword: event.target.value }
      });
    },
    [onAction]
  );

  const onWalletPasswordChange = useCallback(
    (value: string) => {
      onAction({
        id: EncryptedFileActionId.SetFormValues,
        payload: { walletPassword: value }
      });
    },
    [onAction]
  );

  const handleWalletPasswordNext = useCallback(() => {
    goToStep(EncryptedFileStep.ExportFilePassword);
  }, [goToStep]);

  const renderStep = useCallback(
    (route: Route) => {
      switch (route.name) {
        case EncryptedFileStep.WalletPassword:
          return (
            <EncryptedWalletFileWalletPassword
              onGoNext={handleWalletPasswordNext}
              onGoBack={onClose}
              onPasswordChange={onWalletPasswordChange}
              walletPassword={walletPassword}
            />
          );
        case EncryptedFileStep.ExportFilePassword:
          return (
            <ExportFilePassword
              onGoBack={goBack}
              onGoNext={() => {
                goToStep(EncryptedFileStep.ExportFileComplete);
              }}
              handlePasswordChange={onFilePasswordChange}
              passwordValue={filePassword ?? ''}
              fileName={fileName}
              onFileNameChange={onFileNameChange}
            />
          );
        case EncryptedFileStep.ExportFileComplete:
          return (
            <ExportFileComplete
              onGoBack={goBack}
              filePassword={filePassword ?? ''}
              fileName={fileName}
              walletPassword={walletPassword ?? ''}
              onDone={onClose}
            />
          );
        default:
          return <></>;
      }
    },
    [
      goBack,
      onFileNameChange,
      fileName,
      onFilePasswordChange,
      filePassword,
      walletPassword,
      onClose,
      goToStep,
      handleWalletPasswordNext,
      onWalletPasswordChange
    ]
  );

  return (
    // Every step is a pushed page on the shared frame, so the flow owns the header once and each
    // step renders only its body and its pinned action — the same contract Settings gives its
    // sub-pages. The first step used to open as a sheet over an empty page, which is where the
    // box around the page, the sheet's own margins and the stranded CTA all came from.
    <SubPageHeaderProvider value={{ title: t('encryptedWalletFile'), onBack: onClose }}>
      <form
        onSubmit={handleSubmit(onSubmit)}
        className="flex min-h-0 flex-1 flex-col"
        data-testid="encrypted-file-manager-flow"
      >
        <Navigator renderRoute={renderStep} />
      </form>
    </SubPageHeaderProvider>
  );
};

const NavigatorWrapper: React.FC<EncryptedFileManagerProps> = () => {
  return (
    <NavigatorProvider routes={ROUTES} initialRouteName={EncryptedFileStep.WalletPassword}>
      <EncryptedFileManager />
    </NavigatorProvider>
  );
};

export { NavigatorWrapper as EncryptedFileFlow };

import * as Actions from 'lib/miden/back/actions';
import { PublicError } from 'lib/miden/back/public-error';
import { createDisabledShieldSnapshot, shieldBackRouter } from 'lib/miden/back/shield-router';
import { startTransactionProcessing } from 'lib/miden/back/transaction-processor';
import { MidenMessageType } from 'lib/miden/types';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';
import { WalletMessageType, WalletRequest, WalletResponse } from 'lib/shared/types';

/**
 * The ONE request switch shared by both in-process intercom adapters (mobile via
 * Capacitor, desktop via Tauri). Neither platform has a service worker, so both
 * call the backend `Actions` directly instead of port-messaging `back/main.ts`.
 *
 * It lives in its own module because the two adapters had drifted: desktop-adapter
 * handled 16 message types while mobile-adapter handled 27, and the 11 it was
 * missing were exactly the guardian surface (`SignWordRequest`,
 * `RevealHotKeyRequest`, `CheckGuardianDriftRequest`, …). Those fell through to
 * `default:`, which returns `undefined`, and every store wrapper in
 * `lib/store/index.ts` then dereferences the response — so guardian sync, the
 * hot-key rotation gate and "Reveal guardian keys" failed on desktop with a
 * TypeError that read to the user as a wrong password. One switch, two callers,
 * no drift.
 *
 * `label` only names the adapter in the unknown-type warning; behavior is identical.
 */
export async function processInProcessRequest(req: WalletRequest, label: string): Promise<WalletResponse | void> {
  switch (req?.type) {
    case WalletMessageType.PlatformUnlockRequest:
    case WalletMessageType.PlatformResetRequest:
      throw new Error('Platform authentication unavailable');
    case WalletMessageType.RebuildWalletStorageRequest: {
      const { rebuildWalletStorage } = await import('lib/miden/back/storage-recovery');
      return { type: WalletMessageType.RebuildWalletStorageResponse, result: await rebuildWalletStorage() };
    }
    case WalletMessageType.GetStateRequest: {
      const state = await Actions.getFrontState();
      return {
        type: WalletMessageType.GetStateResponse,
        state
      };
    }

    case WalletMessageType.NewWalletRequest:
      // No casts: `WalletRequest` is a discriminated union, so this case narrows
      // `req` to `NewWalletRequest` and the compiler checks the call. It used to
      // pass `(password, mnemonic, ownMnemonic)` through `as any` on desktop,
      // which dropped `walletType`/`guardianEndpoint` and shifted every remaining
      // argument one position left — `Vault.spawn` then wiped storage and threw.
      await Actions.registerNewWallet(
        req.walletType,
        req.password,
        req.mnemonic,
        req.ownMnemonic,
        req.guardianEndpoint,
        req.accessCode
      );
      return { type: WalletMessageType.NewWalletResponse };

    case WalletMessageType.NewWalletFromHotKeyRequest:
      await Actions.registerWalletFromHotKey(req.password, req.keyPairPayload, req.guardianEndpoint);
      return { type: WalletMessageType.NewWalletFromHotKeyResponse };

    case WalletMessageType.ImportFromClientRequest:
      await Actions.registerImportedWallet(req.password, req.mnemonic, req.walletAccounts, req.importedAccounts);
      return { type: WalletMessageType.ImportFromClientResponse };

    case WalletMessageType.UnlockRequest:
      await Actions.unlock(req.password);
      // Claims requeued while the vault was locked have nothing else to restart them off the extension (#1202).
      startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      return { type: WalletMessageType.UnlockResponse };

    case WalletMessageType.LockRequest:
      await Actions.lock();
      return { type: WalletMessageType.LockResponse };

    case WalletMessageType.CreateAccountRequest:
      await Actions.createHDAccount(req.walletType, req.name);
      return { type: WalletMessageType.CreateAccountResponse };

    case WalletMessageType.UpdateCurrentAccountRequest:
      await Actions.updateCurrentAccount(req.accountPublicKey);
      return { type: WalletMessageType.UpdateCurrentAccountResponse };

    case WalletMessageType.RemoveSeedPhraseRequest:
      await Actions.removeSeedPhrase(req.password);
      return { type: WalletMessageType.RemoveSeedPhraseResponse };
    case WalletMessageType.ProvideRecoverySeedRequest:
      await Actions.provideRecoverySeed(req.transactionId, req.mnemonic, req.action);
      if (req.action.type === 'switch-signature-scheme') {
        startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      }
      return { type: WalletMessageType.ProvideRecoverySeedResponse };
    case WalletMessageType.GuardianSignatureSchemeStatusRequest:
      return {
        type: WalletMessageType.GuardianSignatureSchemeStatusResponse,
        status: await Actions.getGuardianSignatureSchemeStatus(req.accountPublicKey)
      };
    case WalletMessageType.SwitchGuardianSignatureSchemeRequest: {
      const transactionId = await Actions.switchGuardianSignatureScheme(req.accountPublicKey, req.reviewToken);
      startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      return { type: WalletMessageType.SwitchGuardianSignatureSchemeResponse, transactionId };
    }
    case WalletMessageType.PrepareRecoveryRequest:
      return {
        type: WalletMessageType.PrepareRecoveryResponse,
        ...(await Actions.prepareRecoveryTransaction(req.transactionId))
      };
    case WalletMessageType.ReleaseRecoveryRequest:
      await Actions.releaseRecoveryAuthorization(req.transactionId);
      return { type: WalletMessageType.ReleaseRecoveryResponse };

    case WalletMessageType.RevealMnemonicRequest: {
      const mnemonic = await Actions.revealMnemonic(req.password);
      return {
        type: WalletMessageType.RevealMnemonicResponse,
        mnemonic
      };
    }

    case WalletMessageType.ExportWalletBackupMaterialRequest: {
      const material = await Actions.exportWalletBackupMaterial(req.password);
      return {
        type: WalletMessageType.ExportWalletBackupMaterialResponse,
        material
      };
    }

    case WalletMessageType.RevealPrivateKeyRequest: {
      const privateKey = await Actions.revealPrivateKey(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RevealPrivateKeyResponse,
        privateKey: privateKey ?? ''
      };
    }

    case WalletMessageType.ExportAccountFileRequest: {
      const accountFileBase64 = await Actions.exportAccountFile(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.ExportAccountFileResponse,
        accountFileBase64
      };
    }

    case WalletMessageType.RevealHotKeyRequest: {
      const keyPairPayload = await Actions.revealHotKey(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RevealHotKeyResponse,
        keyPairPayload: keyPairPayload ?? ''
      };
    }

    case WalletMessageType.RemoveAccountRequest:
      await Actions.removeAccount(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RemoveAccountResponse
      };

    case WalletMessageType.EditAccountRequest:
      await Actions.editAccount(req.accountPublicKey, req.name);
      return {
        type: WalletMessageType.EditAccountResponse
      };

    case WalletMessageType.ImportAccountRequest: {
      const importedAccountPublicKey = await Actions.importAccount(req.privateKey, req.name);
      return {
        type: WalletMessageType.ImportAccountResponse,
        accountPublicKey: importedAccountPublicKey ?? ''
      };
    }

    case WalletMessageType.UpdateSettingsRequest:
      await Actions.updateSettings(req.settings);
      return {
        type: WalletMessageType.UpdateSettingsResponse
      };

    case WalletMessageType.GetSpendingLimitRequest: {
      const configuration = await Actions.getSpendingLimit(req.accountId);
      return {
        type: WalletMessageType.GetSpendingLimitResponse,
        ...(configuration !== undefined && { configuration })
      };
    }

    case WalletMessageType.SaveSpendingLimitRequest: {
      const configuration = await Actions.saveSpendingLimit(req.draft, req.observedRevision, req.strictlyAuthenticated);
      return {
        type: WalletMessageType.SaveSpendingLimitResponse,
        ...(configuration !== undefined && { configuration })
      };
    }

    case WalletMessageType.AssessSpendingLimitRequest: {
      const assessment = await Actions.assessOutgoingSpendingLimit(req.accountId, req.spends);
      return {
        type: WalletMessageType.AssessSpendingLimitResponse,
        ...(assessment !== undefined && { assessment })
      };
    }

    case WalletMessageType.GetStrictAuthenticationProtectorsRequest:
      return {
        type: WalletMessageType.GetStrictAuthenticationProtectorsResponse,
        protectors: await Actions.getStrictAuthenticationProtectors()
      };

    case WalletMessageType.VerifyStrictActionAuthenticationRequest:
      await Actions.verifyStrictActionAuthentication(req.credential, req.purpose);
      return { type: WalletMessageType.VerifyStrictActionAuthenticationResponse };

    case WalletMessageType.SignTransactionRequest: {
      const signature = await Actions.signTransaction(req.publicKey, req.signingInputs);
      return {
        type: WalletMessageType.SignTransactionResponse,
        signature
      };
    }

    case WalletMessageType.SignWordRequest: {
      const wordSignature =
        req.rotationProposal === true
          ? await Actions.signWord(req.publicKey, req.wordHex, req.transactionId, true)
          : await Actions.signWord(req.publicKey, req.wordHex, req.transactionId);
      return {
        type: WalletMessageType.SignWordResponse,
        signature: wordSignature
      };
    }

    case WalletMessageType.SignEvmRequest: {
      const evmSignResult = await Actions.signEvm(req.accountPublicKey, req.operation);
      return {
        type: WalletMessageType.SignEvmResponse,
        result: evmSignResult
      };
    }

    case WalletMessageType.SignRelayRequest: {
      const relaySignResult = await Actions.signRelay(req.accountPublicKey, req.request);
      return {
        type: WalletMessageType.SignRelayResponse,
        result: relaySignResult
      };
    }

    case WalletMessageType.PerpsListBurnersRequest:
      return {
        type: WalletMessageType.PerpsListBurnersResponse,
        burners: await Actions.perpsListBurners(req.accountPublicKey)
      };

    case WalletMessageType.PerpsCreateBurnerRequest:
      return {
        type: WalletMessageType.PerpsCreateBurnerResponse,
        burner: await Actions.perpsCreateBurner(req.accountPublicKey, req.alias)
      };

    case WalletMessageType.PerpsRenameBurnerRequest:
      return {
        type: WalletMessageType.PerpsRenameBurnerResponse,
        burners: await Actions.perpsRenameBurner(req.accountPublicKey, req.burnerIndex, req.alias)
      };

    case WalletMessageType.PerpsRestoreBurnersRequest:
      return {
        type: WalletMessageType.PerpsRestoreBurnersResponse,
        burners: await Actions.perpsRestoreBurners(req.accountPublicKey, req.discovered)
      };

    case WalletMessageType.PerpsPreviewBurnerAddressesRequest:
      return {
        type: WalletMessageType.PerpsPreviewBurnerAddressesResponse,
        addresses: await Actions.perpsPreviewBurnerAddresses(req.accountPublicKey, req.startIndex, req.count)
      };

    case WalletMessageType.PerpsEnsureAgentRequest:
      return {
        type: WalletMessageType.PerpsEnsureAgentResponse,
        result: await Actions.perpsEnsureAgent(req.accountPublicKey, req.burnerIndex, {
          forceRotate: req.forceRotate
        })
      };

    case WalletMessageType.PerpsMarkAgentApprovedRequest:
      await Actions.perpsMarkAgentApproved(req.accountPublicKey, req.burnerIndex, req.agentAddress);
      return {
        type: WalletMessageType.PerpsMarkAgentApprovedResponse
      };

    case WalletMessageType.PerpsSignL1ActionRequest:
      return {
        type: WalletMessageType.PerpsSignL1ActionResponse,
        result: await Actions.perpsSignL1Action(req.accountPublicKey, req.burnerIndex, req.action, {
          vaultAddress: req.vaultAddress,
          expiresAfter: req.expiresAfter
        })
      };

    case WalletMessageType.PerpsSignUserActionRequest:
      if (req.platformCredential !== undefined) {
        throw new Error('Platform authentication unavailable');
      }
      return {
        type: WalletMessageType.PerpsSignUserActionResponse,
        result: await Actions.perpsSignUserAction(req.accountPublicKey, req.burnerIndex, req.action, {
          credential: req.credential,
          authPurpose: req.authPurpose
        })
      };

    case WalletMessageType.PerpsSignBurnerEvmOpRequest:
      return {
        type: WalletMessageType.PerpsSignBurnerEvmOpResponse,
        result: await Actions.perpsSignBurnerEvmOp(req.accountPublicKey, req.burnerIndex, req.request)
      };

    case WalletMessageType.PredictionsListBurnersRequest:
      return {
        type: WalletMessageType.PredictionsListBurnersResponse,
        burners: await Actions.predictionsListBurners(req.accountPublicKey)
      };

    case WalletMessageType.PredictionsCreateBurnerRequest:
      return {
        type: WalletMessageType.PredictionsCreateBurnerResponse,
        burner: await Actions.predictionsCreateBurner(req.accountPublicKey, req.alias)
      };

    case WalletMessageType.PredictionsRenameBurnerRequest:
      return {
        type: WalletMessageType.PredictionsRenameBurnerResponse,
        burners: await Actions.predictionsRenameBurner(req.accountPublicKey, req.burnerIndex, req.alias)
      };

    case WalletMessageType.PredictionsRestoreBurnersRequest:
      return {
        type: WalletMessageType.PredictionsRestoreBurnersResponse,
        burners: await Actions.predictionsRestoreBurners(req.accountPublicKey, req.discovered)
      };

    case WalletMessageType.PredictionsPreviewBurnerAddressesRequest:
      return {
        type: WalletMessageType.PredictionsPreviewBurnerAddressesResponse,
        addresses: await Actions.predictionsPreviewBurnerAddresses(req.accountPublicKey, req.startIndex, req.count)
      };

    case WalletMessageType.PredictionsEnsureAgentRequest:
      return {
        type: WalletMessageType.PredictionsEnsureAgentResponse,
        result: await Actions.predictionsEnsureAgent(req.accountPublicKey, req.burnerIndex, {
          forceRotate: req.forceRotate
        })
      };

    case WalletMessageType.PredictionsMarkAgentApprovedRequest:
      await Actions.predictionsMarkAgentApproved(req.accountPublicKey, req.burnerIndex, req.agentAddress);
      return {
        type: WalletMessageType.PredictionsMarkAgentApprovedResponse
      };

    case WalletMessageType.PredictionsSignL1ActionRequest:
      return {
        type: WalletMessageType.PredictionsSignL1ActionResponse,
        result: await Actions.predictionsSignL1Action(req.accountPublicKey, req.burnerIndex, req.action, {
          vaultAddress: req.vaultAddress,
          expiresAfter: req.expiresAfter
        })
      };

    case WalletMessageType.PredictionsSignUserActionRequest:
      if (req.platformCredential !== undefined) {
        throw new Error('Platform authentication unavailable');
      }
      return {
        type: WalletMessageType.PredictionsSignUserActionResponse,
        result: await Actions.predictionsSignUserAction(req.accountPublicKey, req.burnerIndex, req.action, {
          credential: req.credential
        })
      };

    case WalletMessageType.PredictionsSignBurnerEvmOpRequest:
      return {
        type: WalletMessageType.PredictionsSignBurnerEvmOpResponse,
        result: await Actions.predictionsSignBurnerEvmOp(req.accountPublicKey, req.burnerIndex, req.request)
      };

    case WalletMessageType.ShieldGetOrCreateBurnerRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetOrCreateBurnerResponse,
        burner: await Actions.shieldGetOrCreateBurner(req.accountPublicKey, req.origin, req.chainId, req.mode)
      };

    case WalletMessageType.ShieldRotateBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const burner = await Actions.shieldRotateBurner(req.accountPublicKey, req.origin, req.chainId);
      await shieldBackRouter.onBurnerRotated(req.accountPublicKey, req.origin, burner);
      return {
        type: WalletMessageType.ShieldRotateBurnerResponse,
        burner
      };
    }

    case WalletMessageType.ShieldRetireBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const burner = await Actions.shieldRetireBurner(req.accountPublicKey, req.origin);
      await shieldBackRouter.onBurnerRetired(req.accountPublicKey, req.origin);
      return {
        type: WalletMessageType.ShieldRetireBurnerResponse,
        burner
      };
    }

    case WalletMessageType.ShieldListBurnersRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldListBurnersResponse,
        burners: await Actions.shieldListBurners(req.accountPublicKey, req.includeRetired)
      };

    case WalletMessageType.ShieldUpdateBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const burner = await Actions.shieldUpdateBurner(req.accountPublicKey, req.origin, req.patch);
      await shieldBackRouter.onBurnerUpdated(req.accountPublicKey, req.origin, burner);
      return {
        type: WalletMessageType.ShieldUpdateBurnerResponse,
        burner
      };
    }

    case WalletMessageType.ShieldDerivePreviewRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldDerivePreviewResponse,
        addresses: await Actions.shieldPreviewAddresses(
          req.accountPublicKey,
          req.startSiteIndex,
          req.siteCount,
          req.epochsPerSite,
          req.startEpoch
        )
      };

    case WalletMessageType.ShieldSignEvmOpRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignEvmOpResponse,
        result: await Actions.shieldSignEvmOp(req.accountPublicKey, req.origin, req.chainId, req.request)
      };

    case WalletMessageType.ShieldSignPersonalMessageRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignPersonalMessageResponse,
        result: await Actions.shieldSignPersonalMessage(req.accountPublicKey, req.origin, req.message)
      };

    case WalletMessageType.ShieldSignTypedDataRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignTypedDataResponse,
        result: await Actions.shieldSignTypedData(req.accountPublicKey, req.origin, req.chainId, req.typedData)
      };

    case WalletMessageType.ShieldGetTransitRingStatusRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetTransitRingStatusResponse,
        status: await Actions.shieldGetTransitRingStatus(req.accountPublicKey)
      };

    case WalletMessageType.ShieldEnsureTransitRingRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldEnsureTransitRingResponse,
        status: await Actions.shieldEnsureTransitRing(req.accountPublicKey)
      };

    case WalletMessageType.ShieldGetActiveTabStateRequest:
      if (!isBurnerShieldEnabled()) {
        return {
          type: WalletMessageType.ShieldGetActiveTabStateResponse,
          state: createDisabledShieldSnapshot()
        };
      }
      await shieldBackRouter.ensureSessionHydrated();
      return {
        type: WalletMessageType.ShieldGetActiveTabStateResponse,
        state: shieldBackRouter.getActiveTabState()
      };

    case WalletMessageType.ShieldSetSidePanelOpenRequest:
      if (!isBurnerShieldEnabled()) {
        return {
          type: WalletMessageType.ShieldSetSidePanelOpenResponse
        };
      }
      shieldBackRouter.setSidePanelOpen(req.open);
      return {
        type: WalletMessageType.ShieldSetSidePanelOpenResponse
      };

    case WalletMessageType.ShieldResolveConfirmRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldResolveConfirmResponse,
        resolved: shieldBackRouter.resolveConfirm(req.confirmId, req.approved, req.clampedCalls)
      };

    case WalletMessageType.ShieldGetPendingConfirmRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetPendingConfirmResponse,
        confirm: shieldBackRouter.getPendingConfirm(req.confirmId)
      };

    case WalletMessageType.ShieldConnectTabRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldConnectTabResponse,
        state: await shieldBackRouter.connectTabFromPanel(req.accountPublicKey, req.origin, req.chainId, req.mode)
      };

    case WalletMessageType.ShieldDisconnectTabRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldDisconnectTabResponse,
        state: await shieldBackRouter.disconnectTabFromPanel(req.origin)
      };

    case WalletMessageType.ShieldSwitchChainRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSwitchChainResponse,
        state: await shieldBackRouter.switchChainFromPanel(req.accountPublicKey, req.origin, req.chainId)
      };

    case WalletMessageType.ShieldSetModeRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSetModeResponse,
        state: await shieldBackRouter.setModeFromPanel(req.accountPublicKey, req.origin, req.mode)
      };

    case WalletMessageType.ShieldSubmitInternalBatchRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSubmitInternalBatchResponse,
        ...(await shieldBackRouter.submitInternalBatch(
          req.accountPublicKey,
          req.origin,
          req.chainId,
          req.calls,
          req.target
        ))
      };

    case WalletMessageType.PersistNewHotKeyRequest: {
      await Actions.persistNewHotKey(req.newHotPubKey, req.newHotCiphertext);
      return {
        type: WalletMessageType.PersistNewHotKeyResponse
      };
    }

    case WalletMessageType.SwapHotKeyRequest: {
      await Actions.swapHotKey(req.accountPublicKey, req.newHotPubKey, req.expectedHotPubKey);
      return {
        type: WalletMessageType.SwapHotKeyResponse
      };
    }

    case WalletMessageType.ImportHotKeyPairRequest: {
      await Actions.importHotKeyPair(req.accountPublicKey, req.keyPairPayload);
      return {
        type: WalletMessageType.ImportHotKeyPairResponse
      };
    }

    case WalletMessageType.SetGuardianEndpointRequest: {
      await Actions.setGuardianEndpoint(req.accountPublicKey, req.guardianEndpoint);
      return {
        type: WalletMessageType.SetGuardianEndpointResponse
      };
    }

    case WalletMessageType.RevertGuardianEndpointRequest: {
      return {
        type: WalletMessageType.RevertGuardianEndpointResponse,
        outcome: await Actions.revertGuardianEndpointAfterDiscard(
          req.accountPublicKey,
          req.discardedEndpoint,
          req.revertTo
        )
      };
    }

    case WalletMessageType.SetGuardianOperatorCommitmentRequest: {
      await Actions.setGuardianOperatorCommitment(req.accountPublicKey, req.guardianOperatorCommitment);
      return {
        type: WalletMessageType.SetGuardianOperatorCommitmentResponse
      };
    }

    case WalletMessageType.SetGuardianSyncStatusRequest: {
      await Actions.setGuardianSyncStatus(req.accountPublicKey, req.guardianSyncStatus);
      return {
        type: WalletMessageType.SetGuardianSyncStatusResponse
      };
    }

    case WalletMessageType.MarkHotKeyRotatedOutRequest: {
      await Actions.markHotKeyRotatedOut(req.accountPublicKey, req.hotPublicKey, req.onChainHotCommitment);
      return {
        type: WalletMessageType.MarkHotKeyRotatedOutResponse
      };
    }

    case WalletMessageType.RetireRotatedOutHotKeyRequest: {
      await Actions.retireRotatedOutHotKey(req.accountPublicKey, req.expectedHotPubKey);
      return {
        type: WalletMessageType.RetireRotatedOutHotKeyResponse
      };
    }

    case WalletMessageType.BackupRefreshRequest:
      return {
        type: WalletMessageType.BackupRefreshResponse,
        outcome: await Actions.refreshBackup(req.reason)
      };

    case WalletMessageType.BackupDeleteProfileRequest:
      return {
        type: WalletMessageType.BackupDeleteProfileResponse,
        outcome: await Actions.deleteBackup()
      };

    case WalletMessageType.CheckGuardianDriftRequest: {
      const guardianSyncStatus = await Actions.checkGuardianDrift(req.accountPublicKey);
      return {
        type: WalletMessageType.CheckGuardianDriftResponse,
        guardianSyncStatus
      };
    }

    case WalletMessageType.ApplyUserGuardianEndpointRequest: {
      const outcome = await Actions.applyUserGuardianEndpoint(req.accountPublicKey, req.guardianEndpoint);
      return {
        type: WalletMessageType.ApplyUserGuardianEndpointResponse,
        outcome
      };
    }

    case WalletMessageType.StartGuardianRecoveryRequest: {
      const started = await Actions.startGuardianRecovery(req.accountPublicKey);
      return {
        type: WalletMessageType.StartGuardianRecoveryResponse,
        started
      };
    }

    case WalletMessageType.GetPublicKeyForCommitmentRequest: {
      const publicKey = await Actions.getPublicKeyForCommitment(req.commitment);
      return {
        type: WalletMessageType.GetPublicKeyForCommitmentResponse,
        publicKey
      };
    }

    case WalletMessageType.GetAuthSecretKeyRequest: {
      const key = await Actions.getAuthSecretKey(req.key);
      return {
        type: WalletMessageType.GetAuthSecretKeyResponse,
        key
      };
    }

    case WalletMessageType.GetAlertsPublicKeyRequest:
      return {
        type: WalletMessageType.GetAlertsPublicKeyResponse,
        publicKey: await Actions.getAlertsPublicKey()
      };

    case WalletMessageType.SignAlertsLoginRequest:
      return {
        type: WalletMessageType.SignAlertsLoginResponse,
        signatureHex: await Actions.signAlertsLogin(req.message)
      };

    case WalletMessageType.GetAlertsE2eePublicKeyRequest:
      return {
        type: WalletMessageType.GetAlertsE2eePublicKeyResponse,
        publicKeyB64Url: await Actions.getAlertsE2eePublicKey()
      };

    case WalletMessageType.DecryptAlertEnvelopeRequest:
      return {
        type: WalletMessageType.DecryptAlertEnvelopeResponse,
        payload: await Actions.decryptAlertEnvelope(req.envelopeB64Url, req.context)
      };

    case MidenMessageType.DAppGetAllSessionsRequest: {
      const allSessions = await Actions.getAllDAppSessions();
      return {
        type: MidenMessageType.DAppGetAllSessionsResponse,
        sessions: allSessions
      };
    }

    case MidenMessageType.DAppRemoveSessionRequest: {
      const sessions = await Actions.removeDAppSession(req.origin);
      return {
        type: MidenMessageType.DAppRemoveSessionResponse,
        sessions
      };
    }

    case MidenMessageType.PageRequest: {
      const dAppEnabled = await Actions.isDAppEnabled();
      if (dAppEnabled) {
        if (req.payload === 'PING') {
          return {
            type: MidenMessageType.PageResponse,
            payload: 'PONG'
          };
        }
        // PR-4 chunk 8: thread the multi-instance session id through if
        // present so confirmation prompts route to the right session.
        const resPayload = await Actions.processDApp(req.origin, req.payload, req.sessionId);
        return {
          type: MidenMessageType.PageResponse,
          /* c8 ignore next -- dApp response nullish fallback */
          payload: resPayload ?? null
        };
      }
      break;
    }

    // #788 follow-up: the Activity notice's Retry. Mobile/desktop own the
    // import pass in this single realm, so the drain runs right here.
    case WalletMessageType.RetryDeadletteredNotesRequest: {
      const { requeued } = await Actions.retryDeadletteredNotes();
      return { type: WalletMessageType.RetryDeadletteredNotesResponse, requeued };
    }
    // Both in-process adapters must route this: it is the only path telemetry has off
    // mobile and desktop, and a missing arm here fails silently (`default:` returns
    // undefined, no throw, no failing test). See back/main.ts for the SW's own routing.
    case WalletMessageType.ReportTelemetryEventRequest:
      return Actions.handleReportTelemetryEvent(req);

    case WalletMessageType.EstimateUsdcxBurnFeeRequest:
      return Actions.estimateUsdcxBurnFee(req);

    case WalletMessageType.GetClaimPacketSecretRequest:
      return {
        type: WalletMessageType.GetClaimPacketSecretResponse,
        bundle: await Actions.getClaimPacketSecret(req.packId)
      };

    case WalletMessageType.StageEphemeralClaimSecretRequest:
      await Actions.stageEphemeralClaimSecret(req.txId, req.secretBase64, req.fallbackCandidates);
      return {
        type: WalletMessageType.StageEphemeralClaimSecretResponse
      };

    case WalletMessageType.DeleteEphemeralClaimSecretRequest:
      await Actions.deleteEphemeralClaimSecretByTxId(req.txId);
      return {
        type: WalletMessageType.DeleteEphemeralClaimSecretResponse
      };

    case WalletMessageType.QueueClaimPacketCreateRequest:
      return {
        type: WalletMessageType.QueueClaimPacketCreateResponse,
        result: await Actions.buildClaimPacketCreate(req.input, req.options)
      };

    case WalletMessageType.GetClaimPacketSyncHeightRequest:
      return {
        type: WalletMessageType.GetClaimPacketSyncHeightResponse,
        syncHeight: await Actions.getClaimPacketSyncHeight()
      };

    default:
      console.warn(`${label}: Unknown request type`, req?.type);
  }
}

import { projectTransaction, restoreTransaction } from 'lib/backup/features/history';
import { readReceiptExtra } from 'lib/backup/features/history-receipt';
import { Vault } from 'lib/miden/back/vault';
import { ITransaction, ITransactionStatus, SendTransaction } from 'lib/miden/db/types';
import { claimFeeDecisions, redPacketClaimFeeDustBaseUnits } from 'lib/miden/fees/spendable';
import * as Repo from 'lib/miden/repo';
import { clearStorage } from 'lib/miden/reset';
import { proposalEffectRefusal } from 'lib/miden/transaction/proposal-effect-guard';
import { NoteTypeEnum } from 'lib/miden/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { parseBridgeConfig } from 'lib/remote-config/schema';
import { selectRedPacketsEnabled } from 'lib/remote-config/values';
import { redactText } from 'lib/telemetry/redact';
import { wordlist } from 'lib/telemetry/wordlist';

import { clearEphemeralClaimSecrets, setEphemeralClaimSecret } from './ephemeral-secrets';
import type { ClaimPacketSecretBundle, IClaimPacketRecord } from './types';

describe('claim-links Wave 1 system integration seams', () => {
  it('spendable: recognizes 2-asset Red Packet fee dust for zero-balance recipients', () => {
    expect(redPacketClaimFeeDustBaseUnits(null)).toBe(0n);
    expect(redPacketClaimFeeDustBaseUnits(0)).toBe(0n);
    expect(redPacketClaimFeeDustBaseUnits(10)).toBe(300n);

    const [withoutDust, withDust] = claimFeeDecisions(
      [
        [{ faucetId: '0xusdcx', amount: '1000' }],
        [{ faucetId: '0xusdcx', amount: '1000', extraAssets: [{ faucetId: '0xmiden', amount: '300' }] }]
      ],
      [],
      0n,
      '0xmiden',
      10
    );

    expect(withoutDust?.shortfall).toBe(true);
    expect(withDust?.shortfall).toBe(false);
    expect(withDust?.admission).toBe('known_sufficient');
  });

  it('proposal-effect-guard: allows 1..20 Red Packet output notes and multi-asset outflow, rejects mismatches', () => {
    const tx = new SendTransaction('acc', 1_000n, 'acc', '0xusdcx', NoteTypeEnum.Private);
    tx.approvedOutputNoteIds = ['n1', 'n2'];
    tx.extraInputs = {
      claimPacket: {
        packId: 'p1',
        mode: 'group',
        slotCount: 2,
        reclaimHeight: 50,
        faucetId: '0xusdcx',
        totalAmount: '1000',
        feeDustFaucetId: '0xmiden',
        feeDustPerSlot: '300'
      }
    };

    const validView = {
      spent: [
        { faucetId: '0xusdcx', amount: 1_000n },
        { faucetId: '0xmiden', amount: 600n }
      ],
      outgoingNfts: [],
      createdNotes: [
        { id: 'n1', assets: [{ faucetId: '0xusdcx', amount: 500n }, { faucetId: '0xmiden', amount: 300n }], nfts: [] },
        { id: 'n2', assets: [{ faucetId: '0xusdcx', amount: 500n }, { faucetId: '0xmiden', amount: 300n }], nfts: [] }
      ]
    };
    expect(proposalEffectRefusal(tx, validView)).toBeUndefined();

    // Reject unapproved extra note
    const badExtraNoteView = {
      ...validView,
      createdNotes: [...validView.createdNotes, { id: 'n3', assets: [{ faucetId: '0xusdcx', amount: 1n }], nfts: [] }]
    };
    expect(proposalEffectRefusal(tx, badExtraNoteView)).toMatch(/not approved/i);

    // Reject wrong slotCount vs approvedOutputNoteIds
    tx.approvedOutputNoteIds = ['n1'];
    expect(() => proposalEffectRefusal(tx, validView)).toThrow();
  });

  it('backup history & receipt: projects <160B non-secret header and never leaks secrets', () => {
    const tx: ITransaction = {
      id: 'tx-rp-backup',
      type: 'send',
      accountId: '0xacc',
      amount: 1_000n,
      faucetId: '0xusdcx',
      secondaryAccountId: '0xacc',
      status: ITransactionStatus.Completed,
      initiatedAt: 1_000,
      completedAt: 1_005,
      displayIcon: 'SEND',
      extraInputs: {
        claimPacket: {
          packId: '0123456789abcdef0123456789abcdef',
          mode: 'group',
          slotCount: 5,
          reclaimHeight: 500,
          faucetId: '0xusdcx',
          totalAmount: '1000',
          memo: 'secret-free memo'
        }
      }
    };

    const projected = projectTransaction(tx);
    expect(JSON.stringify(projected?.x).length).toBeLessThan(160);
    const restored = restoreTransaction(projected!);
    expect((restored.extraInputs as { claimPacket?: { packId: string } })?.claimPacket?.packId).toBe(
      '0123456789abcdef0123456789abcdef'
    );

    const receipt = readReceiptExtra('send', tx.extraInputs);
    expect(receipt?.claimPacket).toMatchObject({
      packId: '0123456789abcdef0123456789abcdef',
      slotCount: 5
    });
  });

  it('telemetry redact: scrubs claim URLs and bare #v=1&p= fragments', () => {
    const u1 = redactText('Fail at https://bread.miden.xyz/claim#v=1&p=SecretPayload_123 during claim', wordlist);
    expect(u1).not.toContain('SecretPayload_123');
    const u2 = redactText('Relative /claim#v=1&p=SecretPayload_123 and bare #v=1&p=Another_456', wordlist);
    expect(u2).not.toContain('SecretPayload_123');
    expect(u2).not.toContain('Another_456');
  });

  it('remote-config: reads optional features.redPackets and defaults enabled when omitted', () => {
    const baseDoc = {
      version: 1,
      supportedEvmChains: {},
      'bridge-providers': {
        epoch: { allocatorUrl: 'https://a.example', positionsUrl: 'https://p.example', outputs: {} },
        agglayer: { indexerUrl: 'https://i.example' },
        usdcx: { midenDomain: 1, attestationUrl: 'https://at.example', irisUrl: 'https://ir.example' }
      },
      features: { earn: false, redPackets: false }
    };
    const disabled = parseBridgeConfig(baseDoc, 'testnet');
    expect(disabled?.features.redPackets).toBe(false);
    expect(
      selectRedPacketsEnabled({ network: 'testnet', status: 'ready', config: disabled } as BridgeConfigSnapshot)
    ).toBe(false);

    const omittedDoc = { ...baseDoc, features: { earn: false } };
    const enabledDefault = parseBridgeConfig(omittedDoc, 'testnet');
    expect(enabledDefault?.features.redPackets).toBeUndefined();
    expect(
      selectRedPacketsEnabled({ network: 'testnet', status: 'ready', config: enabledDefault } as BridgeConfigSnapshot)
    ).toBe(true);
  });

  it('repo v4 & reset: omits ClaimPackets from exportDb, clears on importDb & reset', async () => {
    await Repo.db.open();
    await Repo.claimPackets.clear();

    const row: IClaimPacketRecord = {
      packId: 'pack-repo-v4',
      role: 'sent',
      mode: 'group',
      network: 'testnet',
      senderAccountId: '0x1111',
      faucetId: '0x2222',
      totalAmount: '500',
      slotCount: 1,
      createdAtBlock: 1,
      reclaimHeight: 10,
      createdAt: 100,
      updatedAt: 100,
      slots: []
    };
    await Repo.claimPackets.put(row);
    const dump = JSON.parse(await Repo.exportDb());
    expect(dump[Repo.Table.ClaimPackets]).toBeUndefined();

    await Repo.importDb(JSON.stringify({ [Repo.Table.Transactions]: [] }));
    await expect(Repo.claimPackets.toArray()).resolves.toEqual([]);

    await Repo.claimPackets.put(row);
    setEphemeralClaimSecret('reset-tx', new Uint8Array(32).fill(9));
    await clearStorage(true);
    await expect(Repo.claimPackets.toArray()).resolves.toEqual([]);
    clearEphemeralClaimSecrets();
  });

  it('vault: stores, retrieves, deletes, and clears AES-GCM encrypted ClaimPacketSecretBundle', async () => {
    const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const vault = new Vault(aesKey);
    const bundle: ClaimPacketSecretBundle = {
      packId: 'pack-vault-1',
      mode: 'individual',
      network: 'testnet',
      createdAtBlock: 10,
      reclaimHeight: 50,
      senderAccountIdHex: '0x111111111111111111111111111111',
      faucetIdHex: '0x222222222222222222222222222222',
      amounts: ['100', '200'],
      slotKeysHex: ['aa'.repeat(16), 'bb'.repeat(16)],
      createdAt: 1234
    };

    expect(await vault.getClaimPacketSecret('missing')).toBeNull();
    await vault.saveClaimPacketSecret(bundle);
    expect(await vault.getClaimPacketSecret('pack-vault-1')).toEqual(bundle);

    await vault.deleteClaimPacketSecret('pack-vault-1');
    expect(await vault.getClaimPacketSecret('pack-vault-1')).toBeNull();

    await vault.saveClaimPacketSecret(bundle);
    await vault.clearAllClaimPacketSecrets();
    expect(await vault.getClaimPacketSecret('pack-vault-1')).toBeNull();
  });
});

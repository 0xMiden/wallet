// The Durable Object of the Releaser. There is one instance, and only it uses WebAssembly.
// eslint-disable-next-line import/no-unresolved -- The Workers runtime provides this module; no package holds it.
import { DurableObject } from 'cloudflare:workers';

import { proverUrlOf } from './local';
import { makeOperations } from './passthrough';
import type { Quota } from './quota';
import { ReleaserCore } from './releaser';
import { createSession } from './sdk-session';
import type {
  CheckResult,
  CollateralTerms,
  Env,
  NoteSight,
  ReleasePayload,
  ReleaserClient,
  ReleaseResult,
  SubmitPermit,
  ValidateResult
} from './types';
import artifact from '../contracts/passthrough.testnet.json';
import type { VendoredSdk } from '../vendor/sdk.mjs';

const QUOTA = 'quota';

export class ReleaserObject extends DurableObject<Env> implements ReleaserClient {
  private readonly core: ReleaserCore<VendoredSdk>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const proverUrl = proverUrlOf(env.LOCAL_PROVER_URL, artifact.proverUrl);
    const { kv } = ctx.storage;
    this.core = new ReleaserCore(
      createSession(proverUrl),
      makeOperations(artifact, proverUrl),
      { read: () => kv.get<Quota>(QUOTA) ?? null, write: quota => kv.put(QUOTA, quota) },
      () => Date.now()
    );
  }

  validate(payload: ReleasePayload, allocatorId?: string): Promise<ValidateResult> {
    return this.core.validate(payload, allocatorId);
  }

  release(
    payload: ReleasePayload,
    submitBefore: number,
    permit: SubmitPermit,
    terms?: CollateralTerms
  ): Promise<ReleaseResult> {
    return this.core.release(payload, submitBefore, permit, terms);
  }

  check(payload: ReleasePayload): Promise<CheckResult> {
    return this.core.check(payload);
  }

  look(payload: ReleasePayload): Promise<NoteSight> {
    return this.core.look(payload);
  }
}

// The Durable Object of one release, named by the release ID. It only connects ReleaseController to the storage, the
// alarm, the keys and the Releaser. The Jest tests do not load this file, because `cloudflare:workers` exists only in
// the Workers runtime.
// eslint-disable-next-line import/no-unresolved -- The Workers runtime provides this module; no package holds it.
import { DurableObject } from 'cloudflare:workers';

import { makeEpochClient } from './epoch-client';
import { fundingDeadlineOf } from './local';
import { ReleaseController, toOutcome, type Outcome, type PutOutcome } from './release';
import type { Release } from './state';
import type { Env, ReleaseBody, ReleaseView } from './types';

/** The name of the one Releaser. */
const RELEASER_NAME = 'releaser';
/** The Epoch service for Miden testnet. It gets the orders, so no request and no variable can change it. */
const EPOCH_URL = 'https://testnet-dev.epochprotocol.xyz';
const ROW = 'row';
const BODY = 'body';

export class ReleaseObject extends DurableObject<Env> {
  private readonly controller: ReleaseController;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage, id } = ctx;
    this.controller = new ReleaseController({
      id: () => {
        if (id.name === undefined) throw new Error('release_without_name');
        return id.name;
      },
      store: {
        row: () => storage.kv.get<Release>(ROW) ?? null,
        body: () => storage.kv.get<Uint8Array<ArrayBuffer>>(BODY) ?? null,
        save: (row, body) => {
          storage.kv.put(ROW, row);
          if (body !== undefined) storage.kv.put(BODY, body);
        },
        deleteBody: () => {
          storage.kv.delete(BODY);
        },
        deleteAll: async () => {
          await storage.deleteAlarm();
          await storage.deleteAll();
        },
        alarmAt: () => storage.getAlarm(),
        setAlarm: at => storage.setAlarm(at)
      },
      releaser: () => {
        // A new stub for each call, because a stub is broken after an error.
        const stub = env.RELEASER.get(env.RELEASER.idFromName(RELEASER_NAME));
        return {
          validate: (payload, allocatorId) => stub.validate(payload, allocatorId),
          release: (payload, submitBefore, permit, terms) => stub.release(payload, submitBefore, permit, terms),
          check: payload => stub.check(payload),
          look: payload => stub.look(payload)
        };
      },
      epoch: makeEpochClient(EPOCH_URL),
      keys: () => ({ current: env.PAYLOAD_KEY, previous: env.PAYLOAD_KEY_PREVIOUS }),
      fundingDeadlineMs: fundingDeadlineOf(env.LOCAL_FUNDING_DEADLINE_MS),
      now: () => Date.now(),
      random: () => Math.random()
    });
  }

  put(body: ReleaseBody): Promise<Outcome<PutOutcome>> {
    return toOutcome(this.controller.put(body));
  }

  get(): Promise<Outcome<ReleaseView>> {
    return toOutcome(this.controller.get());
  }

  cancel(): Promise<Outcome<ReleaseView>> {
    return toOutcome(this.controller.cancel());
  }

  alarm(): Promise<void> {
    return this.controller.alarm();
  }
}

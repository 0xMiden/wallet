// POST /admin/api/chains/pause and POST /admin/api/chains/targets: the run-time controls of a chain. The Sender of the
// chain stores them and records the operator and the time of each change. After the write, the route updates the
// control cache of the isolate (src/control.ts), so the public routes of this isolate use the change at once. The other
// isolates use it at most CONTROL_CACHE_MS later.
//
// The rules:
// - A paused chain is still a valid chain here, so an operator can resume it.
// - A target list has 1 to MAX_TARGETS distinct addresses, none of them the zero address. `targets: null` removes
//   the list, so the deploy config applies again.
// - On a chain with call rules the list can only narrow the rules: each address must be a target of a rule, and a
//   call must still match a rule. On a chain with `allowedTargets` the list takes the place of that list.
import { targetsChangeLines, targetsCountText } from '../../audit';
import type { ChainConfig } from '../../config';
import { deployTargets, servedChain } from '../../control';
import { json, readJson } from '../../http';
import { address, fail, safeInteger, shape } from '../../parse';
import { parsed } from '../../routes/relay';
import type { ChainControl, ControlWrite } from '../../sender';
import {
  MAX_TARGET_LABEL,
  MAX_TARGETS,
  type AdminContext,
  type AdminHandler,
  type ChainControlResponse,
  type ChainControlView,
  type PauseRequest,
  type TargetEntry,
  type TargetsRequest
} from '../contract';
import { appendAudit } from './audit';

/** Printable characters only: no control character and no format character (bidi, zero width). */
const LABEL_TEXT = /^[^\p{Cc}\p{Cf}]+$/u;

/** The control of a chain for the page: the stored control and the deploy values of the chain. */
export function controlView(chain: ChainConfig, control: ChainControl): ChainControlView {
  const deploy = deployTargets(chain);
  return {
    paused: control.paused,
    pausedChange: control.pausedChange,
    targets: {
      source: control.targets === null ? 'deploy' : 'dashboard',
      rules: chain.allowedCalls !== null,
      list: control.targets ?? deploy.map(target => ({ address: target, label: null })),
      deploy,
      change: control.targetsChange
    }
  };
}

/**
 * On a chain with call rules, the list can only narrow the rules: an address that no rule names would relay no call,
 * so the route refuses it. On a chain with `allowedTargets`, the list takes its place and can hold any address.
 */
function checkRuleTargets(chain: ChainConfig, targets: readonly TargetEntry[] | null): void {
  if (targets === null || chain.allowedCalls === null) return;
  const ruled = deployTargets(chain);
  targets.forEach((target, index) => {
    if (!ruled.includes(target.address)) {
      fail(`targets.${index}.address`, 'must be a target of the call rules of the chain');
    }
  });
}

/** Null, or the trimmed label: 1 to MAX_TARGET_LABEL characters (UTF-16 code units) of printable text. */
function parseLabel(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') fail(path, 'must be null or a string');
  const label = value.trim();
  if (label.length === 0 || label.length > MAX_TARGET_LABEL || !LABEL_TEXT.test(label)) {
    fail(path, `must be 1 to ${MAX_TARGET_LABEL} printable characters`);
  }
  return label;
}

/** A list of 1 to MAX_TARGETS distinct addresses that are not the zero address, in request order. */
function parseTargets(value: unknown): TargetEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TARGETS) {
    fail('targets', `must be null or an array of 1 to ${MAX_TARGETS} targets`);
  }
  const targets: TargetEntry[] = [];
  value.forEach((entry: unknown, index) => {
    const path = `targets.${index}`;
    const fields = shape(entry, path, ['address', 'label']);
    const target = address(fields.address, `${path}.address`);
    if (targets.some(known => known.address === target)) fail(`${path}.address`, 'repeats a target address');
    targets.push({ address: target, label: parseLabel(fields.label, `${path}.label`) });
  });
  return targets;
}

function parsePause(body: Record<string, unknown>): PauseRequest {
  const fields = shape(body, 'body', ['chainId', 'paused']);
  const { paused } = fields;
  if (typeof paused !== 'boolean') fail('paused', 'must be a boolean');
  return { chainId: safeInteger(fields.chainId, 'chainId', 1), paused };
}

function parseTargetsRequest(body: Record<string, unknown>): TargetsRequest {
  const fields = shape(body, 'body', ['chainId', 'targets']);
  return {
    chainId: safeInteger(fields.chainId, 'chainId', 1),
    targets: fields.targets === null ? null : parseTargets(fields.targets)
  };
}

/** Keep the control in the cache of the isolate and answer it. */
function answer(context: AdminContext, chain: ChainConfig, control: ChainControl, logged: boolean): Response {
  context.controls.store(chain.chainId, control);
  const body: ChainControlResponse = { chainId: chain.chainId, control: controlView(chain, control), logged };
  return json(body);
}

function pausedText(control: ChainControl): string {
  return control.paused ? 'paused' : 'running';
}

export const pauseChain: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parsePause(body));
  // The deploy config, not the controls: a paused chain is valid here.
  const chain = servedChain(context.config, request.chainId);
  const write: ControlWrite = await context.senders(chain.chainId).setPaused(request.paused, context.operator.email);
  // The Sender holds the control, and the settings instance holds the log: the entry comes after the change.
  const logged = await appendAudit(context, {
    chainId: chain.chainId,
    action: request.paused ? 'chain_paused' : 'chain_resumed',
    before: pausedText(write.before),
    after: pausedText(write.after),
    details: []
  });
  return answer(context, chain, write.after, logged);
};

export const setTargets: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseTargetsRequest(body));
  const chain = servedChain(context.config, request.chainId);
  parsed(() => checkRuleTargets(chain, request.targets));
  const write = await context.senders(chain.chainId).setTargets(request.targets, context.operator.email);
  const before = controlView(chain, write.before).targets;
  const after = controlView(chain, write.after).targets;
  const logged = await appendAudit(context, {
    chainId: chain.chainId,
    action: request.targets === null ? 'targets_reset' : 'targets_set',
    before: targetsCountText(before.list, before.deploy),
    after: targetsCountText(after.list, after.deploy),
    details: targetsChangeLines(before.list, after.list)
  });
  return answer(context, chain, write.after, logged);
};

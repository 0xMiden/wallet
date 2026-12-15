// POST /admin/api/gas-mode: the gas mode of the Worker at run time. The settings instance stores the value and records
// the operator and the time of each change (src/gas-mode.ts). After the write, the route updates the cache of the
// isolate (src/control.ts), so the public routes of this isolate use the change at once. The other isolates use it at
// most CONTROL_CACHE_MS later.
//
// The rules:
// - `mode: null` removes the dashboard value, so GAS_MODE applies again.
// - `deduct` needs values that `sponsor` does not (a fee recipient, and a native price on each served chain). The route
//   refuses `deduct` with `400 invalid_request` when the deploy config does not pass the `deduct` rules of the config
//   parser; the message names what is missing. `sponsor` is always accepted.
// - The same value again is a change too.
import type { GasMode } from '../../config';
import { ApiError, invalidRequest } from '../../errors';
import { deductProblemOf, type GasModeSetting } from '../../gas-mode';
import { json, readJson } from '../../http';
import { fail, shape } from '../../parse';
import { parsed } from '../../routes/relay';
import type { AdminContext, AdminHandler, GasModeRequest, GasModeResponse, GasModeView } from '../contract';

/** The gas mode for the page: the setting, the deploy value and whether `deduct` can be set. */
export function gasModeView(deploy: GasMode, setting: GasModeSetting, deductProblem: string | null): GasModeView {
  return {
    effective: setting.mode ?? deploy,
    deploy,
    source: setting.mode === null ? 'deploy' : 'dashboard',
    change: setting.change,
    deductAvailable: deductProblem === null,
    deductProblem
  };
}

/**
 * The gas mode for the overview, read from the settings and not from the cache, so the operator sees the stored value.
 * The read also updates the cache of the isolate. When the read fails, the last value of the isolate applies; with no
 * value, `503 service_unavailable`.
 */
export async function readGasModeView(context: AdminContext): Promise<GasModeView> {
  const setting = await context.controls.freshGasMode(context.settings);
  return gasModeView(context.config.gasMode, setting, deductProblemOf(context.env));
}

function modeOf(value: unknown): GasMode | null {
  switch (value) {
    case null:
    case 'sponsor':
    case 'deduct':
      return value;
    default:
      fail('mode', 'must be "sponsor", "deduct" or null');
  }
}

function parseGasModeRequest(body: Record<string, unknown>): GasModeRequest {
  const fields = shape(body, 'body', ['mode']);
  return { mode: modeOf(fields.mode) };
}

/** Store the setting. A storage failure is `503 service_unavailable`, and nothing is known to have changed. */
async function store(context: AdminContext, mode: GasMode | null): Promise<GasModeSetting> {
  try {
    return await context.settings.setGasMode(mode, context.operator.email);
  } catch {
    // A fixed text only.
    console.error('evm-relay: the gas mode setting could not be stored.');
    throw new ApiError(503, 'service_unavailable', 'The service is not available.');
  }
}

export const setGasMode: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseGasModeRequest(body));
  const deductProblem = deductProblemOf(context.env);
  if (request.mode === 'deduct' && deductProblem !== null) throw invalidRequest(deductProblem);
  const setting = await store(context, request.mode);
  context.controls.storeGasMode(setting);
  const answer: GasModeResponse = { gasMode: gasModeView(context.config.gasMode, setting, deductProblem) };
  return json(answer);
};

import { evaluateActiveRules } from './evaluator';
import { routeRequest } from './router';
import type { Env } from './types';

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return routeRequest(request, env);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      evaluateActiveRules(env.DB, env).then(
        ({ failed, deliveryFailures, quietHoursSuppressed, providerFailures, budgetDeferrals }) => {
          console.info('alerts-push scheduled evaluation', {
            ruleFailures: failed,
            deliveryFailures,
            quietHoursSuppressed,
            providerFailures,
            budgetDeferrals
          });
        }
      )
    );
  }
};

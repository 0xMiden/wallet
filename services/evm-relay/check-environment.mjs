import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FAILURE = 'The evm-relay-production environment is not protected for main.';

export function assertRelayEnvironment(environment, policies) {
  const rules = environment?.protection_rules;
  const policy = environment?.deployment_branch_policy;
  const entries = policies?.branch_policies;

  if (
    environment?.name !== 'evm-relay-production' ||
    !Array.isArray(rules) ||
    !rules.some(
      rule => rule?.type === 'required_reviewers' && Array.isArray(rule.reviewers) && rule.reviewers.length > 0
    ) ||
    policy?.protected_branches !== false ||
    policy?.custom_branch_policies !== true ||
    !Array.isArray(entries) ||
    entries.length !== 1 ||
    policies.total_count !== entries.length ||
    entries[0]?.name !== 'main' ||
    entries[0]?.type !== 'branch'
  ) {
    throw new Error(FAILURE);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const [environment, policies] = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, 'utf8')));
    assertRelayEnvironment(environment, policies);
  } catch {
    console.error(FAILURE);
    process.exitCode = 1;
  }
}

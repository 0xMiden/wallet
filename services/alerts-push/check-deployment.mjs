import { pathToFileURL } from 'node:url';

export function validateAlertsEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Set a valid HTTPS alerts-push base URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || raw.endsWith('/')) {
    throw new Error('alerts-push base URL must be HTTPS with no credentials, query, fragment, or trailing slash');
  }
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
}

export async function checkAlertsDeployment({ endpoint, fetchImpl = fetch }) {
  const base = validateAlertsEndpoint(endpoint);
  const res = await fetchImpl(`${base}/healthz`, { method: 'GET', cache: 'no-store' });
  if (!res.ok) throw new Error(`alerts-push /healthz failed: ${res.status}`);
  const body = await res.json();
  if (!body || body.ok !== true || body.service !== 'alerts-push') {
    throw new Error('alerts-push /healthz returned unhealthy payload');
  }
  return body;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const endpoint = process.env.ALERTS_PUSH_ENDPOINT;
  if (!endpoint) {
    console.error('ALERTS_PUSH_ENDPOINT is required');
    process.exit(1);
  }
  await checkAlertsDeployment({ endpoint });
}

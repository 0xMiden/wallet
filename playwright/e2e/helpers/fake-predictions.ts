import http from 'node:http';
import type { Address } from 'viem';
import { WebSocketServer, type WebSocket } from 'ws';

import { MockHip4Exchange } from '../../../src/lib/predictions/testing/mock-hip4-exchange';
import type { PredictionSideIndex } from '../../../src/lib/predictions/types';

export interface FakePredictionsServer {
  port: number;
  origin: string;
  apiUrl: string;
  wsUrl: string;
  exchange: MockHip4Exchange;
  setStaleMode: (stale: boolean) => void;
  stop: () => Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(payload);
}

/**
 * Starts a local HTTP + WebSocket server wrapping `MockHip4Exchange` for headless Playwright E2E
 * and visual screenshot regression tests.
 */
export async function startFakePredictionsServer(
  network: 'mainnet' | 'testnet' = 'testnet'
): Promise<FakePredictionsServer> {
  const exchange = new MockHip4Exchange(network);
  let staleMode = false;
  const sockets = new Set<WebSocket>();

  exchange.setBroadcastHook((channel, data) => {
    if (staleMode && (channel === 'l2Book' || channel === 'candle')) {
      return;
    }
    const frame = JSON.stringify({ channel, data });
    for (const sock of sockets) {
      if (sock.readyState === sock.OPEN) {
        sock.send(frame);
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
      });
      res.end();
      return;
    }

    const url = req.url ?? '/';
    try {
      if (exchange.faults.rateLimitRemaining > 0 && (url === '/info' || url === '/exchange')) {
        exchange.faults.rateLimitRemaining -= 1;
        sendJson(res, 429, { error: 'rate limited' });
        return;
      }
      if (exchange.faults.failTimeoutRemaining > 0 && url === '/exchange') {
        exchange.faults.failTimeoutRemaining -= 1;
        req.destroy();
        return;
      }

      if (url === '/info' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await exchange.handleInfo(body);
        sendJson(res, 200, result);
        return;
      }

      if (url === '/exchange' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as Parameters<MockHip4Exchange['handleExchange']>[0];
        const result = await exchange.handleExchange(body);
        sendJson(res, 200, result);
        return;
      }

      if (url === '/_control/credit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const address = String(body.address) as Address;
        const amount = String(body.amount ?? '100');
        if (body.target === 'perp') {
          exchange.creditPerpUsdc(address, amount);
          sendJson(res, 200, { credited: amount });
          return;
        }
        if (body.outcomeId !== undefined) {
          const outcomeId = Number(body.outcomeId);
          const side = (Number(body.side ?? 0) === 1 ? 1 : 0) as PredictionSideIndex;
          exchange.creditShares(address, outcomeId, side, amount);
          sendJson(res, 200, { creditedShares: amount, outcomeId, side });
          return;
        }
        const creditRes = exchange.creditSpotUsdc(address, amount);
        sendJson(res, 200, creditRes);
        return;
      }

      if (url === '/_control/price' && req.method === 'POST') {
        const body = await readJsonBody(req);
        exchange.setOutcomeMidPrice(Number(body.outcomeId ?? 101), String(body.yesPx ?? '0.64'));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (url === '/_control/settle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        exchange.settleOutcome(Number(body.outcomeId ?? 101), Number(body.fraction ?? 1));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (url === '/_control/fault' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.staleMode === 'boolean') staleMode = body.staleMode;
        exchange.faults = { ...exchange.faults, ...(body as Record<string, never>) };
        sendJson(res, 200, { ok: true, staleMode });
        return;
      }

      if (url === '/_control/reset' && req.method === 'POST') {
        staleMode = false;
        exchange.reset();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (url === '/_control/state' && req.method === 'GET') {
        sendJson(res, 200, {
          withdrawals: exchange.withdrawals,
          spotSends: exchange.spotSends,
          staleMode
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => {
    sockets.add(ws);
    ws.on('message', raw => {
      try {
        const parsed = JSON.parse(String(raw)) as { method?: string; subscription?: { type?: string; coin?: string } };
        if (parsed.method === 'ping') {
          ws.send(JSON.stringify({ channel: 'pong' }));
          return;
        }
        if (parsed.method === 'subscribe' && parsed.subscription?.type) {
          if (!staleMode && parsed.subscription.type === 'l2Book' && parsed.subscription.coin) {
            ws.send(
              JSON.stringify({
                channel: 'l2Book',
                data: exchange.buildL2Book(parsed.subscription.coin)
              })
            );
          }
        }
      } catch {
        // Ignore invalid WS frames
      }
    });
    ws.on('close', () => sockets.delete(ws));
  });

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    apiUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    exchange,
    setStaleMode(stale) {
      staleMode = stale;
    },
    async stop() {
      for (const s of sockets) s.terminate();
      sockets.clear();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
}

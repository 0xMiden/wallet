import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function trace(operation) {
  const path = process.env.STALE_FOREIGN_LOAD_TRACE;
  if (path) appendFileSync(path, operation + '\n');
}

export class Endpoint {}

export class RpcClient {
  constructor() {
    trace('RpcClient');
  }

  async getBlockHeaderByNumber() {
    return { blockNum: () => 1055 };
  }
}

export const StorageMode = { Private: 'private' };

export const MidenClient = {
  async create({ storeName }) {
    trace('MidenClient.create');
    mkdirSync(join(homedir(), '.miden', 'stores', storeName), { recursive: true });
    let executions = 0;
    return {
      async sync() {
        if (process.env.STALE_FOREIGN_LOAD_FAKE !== 'complete') throw new Error('sync refused');
      },
      async feeFaucetId() {
        return {
          toString: () => 'test-faucet',
          prefix: () => ({ asInt: () => 1 }),
          suffix: () => ({ asInt: () => 2 })
        };
      },
      accounts: { create: async () => ({ id: () => 'test-account' }) },
      compile: { txScript: async () => 'test-script' },
      getSyncHeight: async () => 1000,
      transactions: {
        async executeProgram() {
          executions++;
          if (executions === 2) {
            throw new Error('miden::protocol::account::before_foreign_load: block 1000 has been pruned');
          }
          return { get: () => ({ asInt: () => 6 }) };
        }
      }
    };
  }
};

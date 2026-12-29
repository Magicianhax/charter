import { join } from 'node:path';
import { BatchSettlementChannelManager } from '@x402/evm/batch-settlement/server';
import { startCollector } from '../host/collect.js';
import { BASE_USDC, buildSchemes } from '../x402/seller.js';
import { CLAIM_KEY, NETWORK, PAY_TO } from './payments.js';

/**
 * The collector of src/host/collect.ts as a program for shared-records.test.ts, which kills it. It is the same but for its times and
 * for what it collects: each channel that owes something, each time. Its records and their locks are those of the library.
 *
 *     node --import tsx collecting.ts <data folder> <facilitator> <collect every, ms> <a lock is abandoned after, ms>
 */
const [data, facilitatorUrl, every, abandoned] = process.argv.slice(2) as [string, string, string, string];
const channelDir = join(data, 'x402-channels');
const schemes = buildSchemes({ payTo: PAY_TO, network: NETWORK, facilitatorUrl, claimKey: CLAIM_KEY, channelDir });
const claims = new BatchSettlementChannelManager({ scheme: schemes.batch, facilitator: schemes.facilitator, receiver: PAY_TO, token: BASE_USDC, network: NETWORK });
const start = claims.start.bind(claims);
claims.start = (config = {}) => start({ ...config, claimIntervalSecs: Number(every) / 1000, selectClaimChannels: (channels) => channels });
startCollector({ claims, channelDir, intervalSeconds: 3600, log: (m) => console.log(m), abandonedMs: Number(abandoned), sweepMs: Number(abandoned) });
console.log('collecting');

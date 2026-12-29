import { test } from 'node:test';
import { coreRunsHere } from '../door/test-core.js';
import { killAtEach, OPS } from './killing.js';

test('killed at each request to Docker and the facilitator during a sleep, a wake and a close', { skip: coreRunsHere(), timeout: 600_000 }, async (t) => killAtEach(t, OPS.slice(5)));

// The Durable Object wrappers in src/index.js, loaded through test/cf-stub.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/index.js';
import { RATE_LIMIT, READ_RATE_LIMIT } from '../src/logic.js';

function fakeStorage() {
  const map = new Map();
  return {
    async get(k) { return structuredClone(map.get(k)); },
    async put(k, v) { map.set(k, structuredClone(v)); },
    async deleteAll() { map.clear(); },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

const allowedHits = async (limit) => {
  const rl = new RateLimiter({ storage: fakeStorage() }, {});
  let n = 0;
  while ((await rl.hit(limit)).allowed) n++;
  return n;
};

test('RateLimiter wrapper passes the limit through: reads get READ_RATE_LIMIT, writes RATE_LIMIT', async () => {
  assert.equal(await allowedHits(READ_RATE_LIMIT), READ_RATE_LIMIT);
  assert.equal(await allowedHits(undefined), RATE_LIMIT);
});

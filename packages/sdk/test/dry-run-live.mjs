// Copyright (c) 2026 Thetanuts Finance. MIT License.
// Opt-in, read-only: ODETTE_LIVE=1 node scripts/run-tests.mjs
// Reads the live feed and Base (eth_call only). Never signs or sends.
// RPC: ODETTE_RPC_URL, default https://mainnet.base.org.
// The public RPC allows 25 requests per second. A rate-limited request is
// retried with backoff (at most RETRY_ATTEMPTS sends). A revert is never retried.

import assert from 'node:assert/strict';
import { Interface, JsonRpcProvider, Wallet } from 'ethers';
import {
  OdetteClient,
  ODETTE_REFERRER,
  OPTION_BOOK_ABI,
  OPTION_BOOK_R12,
  minContracts,
  premiumForContracts,
} from '../src/index.ts';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const RETRY_ATTEMPTS = 5;
const RETRY_BASE_MS = 500;
const PRODUCT_PAUSE_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// -32007 is the public RPC's "25/second request limit reached".
function isRateLimit(e) {
  if (!e) return false;
  if (e.code === -32007 || e.code === 429 || e.status === 429) return true;
  if (e.error && isRateLimit(e.error)) return true;
  if (e.info?.error && isRateLimit(e.info.error)) return true;
  if (e.info?.responseStatus?.startsWith?.('429')) return true;
  return /rate limit|request limit|too many requests/i.test(String(e.message ?? ''));
}

// Sends again only the requests that came back rate-limited. Other results
// (a revert included) go back to ethers unchanged.
class RetryingProvider extends JsonRpcProvider {
  async _send(payload) {
    const requests = Array.isArray(payload) ? payload : [payload];
    const done = new Map();
    let pending = requests;
    for (let attempt = 1; ; attempt += 1) {
      let results;
      try {
        results = await super._send(pending.length === 1 && !Array.isArray(payload) ? pending[0] : pending);
      } catch (error) {
        if (!isRateLimit(error) || attempt >= RETRY_ATTEMPTS) throw error;
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      let limited = false;
      for (const r of results) {
        if (r.error && isRateLimit(r.error)) limited = true;
        else if (r.id != null) done.set(r.id, r);
      }
      pending = requests.filter((q) => !done.has(q.id));
      if (pending.length === 0 || !limited || attempt >= RETRY_ATTEMPTS) {
        // Out of attempts: hand ethers the rate-limit errors so the test fails.
        return [...done.values(), ...results.filter((r) => r.error && isRateLimit(r.error))];
      }
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}

// The smallest fill can cost more than 1 USDC (a whole percent of the batch).
// Test with max(1 USDC, smallest fill rounded up to the cent). previewFillOrder
// accepts a premium up to the amount + BUDGET_TOLERANCE_USDC, so the smallest
// fill always fits this amount.
const ONE_USDC = 1_000000n;
const CENT = 10_000n;
function testAmount(o) {
  const min = minContracts(o);
  if (min === null) return ONE_USDC;
  const cost = premiumForContracts(o, min);
  const cents = ((cost + CENT - 1n) / CENT) * CENT;
  return cents > ONE_USDC ? cents : ONE_USDC;
}
const usdc = (n) => `${n / 1_000000n}.${(n % 1_000000n).toString().padStart(6, '0')}`;

if (process.env.ODETTE_LIVE !== '1') {
  console.log('# dry-run-live: skipped (set ODETTE_LIVE=1 to run)');
  process.exit(0);
}

const provider = new RetryingProvider(process.env.ODETTE_RPC_URL ?? 'https://mainnet.base.org', 8453, { staticNetwork: true });
const client = new OdetteClient({ provider });
// A fresh random address holds no USDC: check 11 must fail, checks 1-9 must pass.
// (0x...dEaD is not empty: tokens are burned there.)
const EMPTY_TAKER = Wallet.createRandom().address;

const orders = await client.api.fetchOrders();
const PRODUCTS = ['PUT', 'LINEAR_CALL', 'RANGER', 'CALL_SPREAD', 'PUT_SPREAD'];

await check('live feed returns Odette orders on r12', async () => {
  assert.ok(orders.length > 0, 'no Odette orders in the live book');
  for (const o of orders) {
    assert.ok(PRODUCTS.includes(o.product), o.product);
    assert.equal(o.optionBook, OPTION_BOOK_R12);
  }
  console.log(`  ${orders.length} orders: ${[...new Set(orders.map((o) => o.product))].join(', ')}`);
});

await check('one order per product: calldata carries ODETTE_REFERRER; checks 1-10 pass on chain', async () => {
  const iface = new Interface(OPTION_BOOK_ABI);
  let first = true;
  for (const product of PRODUCTS) {
    const o = orders.find((x) => x.product === product);
    if (!o) {
      console.log(`  ${product}: none listed now`);
      continue;
    }
    const enc = client.optionBook.encodeFillOrder(o);
    assert.equal(iface.decodeFunctionData('fillOrder', enc.data)[2], ODETTE_REFERRER);
    if (!first) await sleep(PRODUCT_PAUSE_MS);
    first = false;
    const amount = testAmount(o);
    const checks = await client.optionBook.checkFill(o, amount, { taker: EMPTY_TAKER });
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    for (const id of [1, 2, 8, 9]) assert.equal(byId[id]?.ok, true, `${product} check ${id}: ${byId[id]?.message}`);
    assert.ok(byId[10], `${product}: check 10 ran`);
    assert.equal(byId[11]?.ok, false, `${product}: an empty taker must fail check 11`);
    console.log(`  ${product} ${o.ticker ?? ''}: maker ${byId[10].ok ? 'can' : 'cannot'} fund ${usdc(amount)} USDC (${byId[10].message})`);
  }
});

await check('referrerFeeSplitBps(ODETTE) reads', async () => {
  const bps = await client.optionBook.getReferrerFeeSplit();
  assert.equal(typeof bps, 'bigint');
  console.log(`  referrerFeeSplitBps(ODETTE) = ${bps}`);
});

console.log(`# dry-run-live: ${passed} passed`);

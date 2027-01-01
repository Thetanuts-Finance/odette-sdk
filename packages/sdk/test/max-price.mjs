// Copyright (c) 2026 Thetanuts Finance. MIT License.
// An order that costs as much as it can ever pay, or more, is refused for every
// product. The most one contract pays, from each implementation's simulatePayout:
//   PUT, LINEAR_CALL  the strike
//   spreads           the width
//   RANGER            k = strike 2 - strike 1 on a symmetric order (the maker posts 2k)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OdetteClient, USDC, OPTION_BOOK_R12 } from '../src/index.ts';
import { fakeChain, recordingSigner } from './helpers/fake-chain.mjs';

const NOW = 1793085599;
const sample = JSON.parse(readFileSync(new URL('./fixtures/feed-sample.json', import.meta.url), 'utf8'));
const TAKER = '0x1111111111111111111111111111111111111111';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const chain = fakeChain({ now: NOW });
const signer = recordingSigner(chain.provider, TAKER);
const clientFor = (body) => new OdetteClient({ provider: chain.provider, signer, fetch: async () => ({ ok: true, status: 200, json: async () => structuredClone(body) }) });
const recorded = await clientFor(sample).api.fetchOrders(NOW);
chain.setBalance(USDC.address, TAKER, 10n ** 15n);
chain.setAllowance(USDC.address, TAKER, OPTION_BOOK_R12, 10n ** 15n);

function mostPaid(o) {
  const s = o.rawApiData.strikes.map(BigInt);
  if (o.product === 'PUT' || o.product === 'LINEAR_CALL') return s[0];
  if (o.product === 'CALL_SPREAD') return s[1] - s[0];
  if (o.product === 'PUT_SPREAD') return s[0] - s[1];
  assert.equal(s[3] - s[2], s[1] - s[0], 'the recorded RANGER is symmetric');
  return s[1] - s[0];
}

async function priced(o, price) {
  const body = structuredClone(sample);
  const e = body.data.orders.find((x) => String(x.order.price) === String(o.order.price) && x.order.implementation === o.rawApiData.implementation);
  e.order.price = String(price);
  e.order.maxCollateralUsable = '100000000000';
  body.data.orders = [e];
  const client = clientFor(body);
  const [order] = await client.api.fetchOrders(NOW);
  assert.ok(order, `${o.product}: the probe passes the whitelist`);
  chain.setAllowance(USDC.address, order.order.maker, OPTION_BOOK_R12, 10n ** 15n);
  chain.setBalance(USDC.address, order.order.maker, 10n ** 15n);
  return { client, order };
}

await check('the recorded feed covers all five products, all priced under what they can pay', () => {
  assert.deepEqual([...new Set(recorded.map((o) => o.product))].sort(), ['CALL_SPREAD', 'LINEAR_CALL', 'PUT', 'PUT_SPREAD', 'RANGER']);
  for (const o of recorded) {
    assert.ok(o.order.price < mostPaid(o), o.product);
    assert.ok(clientFor(sample).optionBook.previewFillOrder(o).numContracts > 0n, o.product);
  }
});

await check('price = most paid, or 3 times it: preview, encode and fill refuse, and nothing is signed', async () => {
  for (const o of recorded) {
    for (const price of [mostPaid(o), mostPaid(o) * 3n]) {
      const { client, order } = await priced(o, price);
      signer.sent.length = 0;
      const amount = 1_000_000_000000n;
      assert.throws(() => client.optionBook.previewFillOrder(order, amount), (e) => e.code === 'INVALID_ORDER' && /cannot make a profit/.test(e.message), o.product);
      assert.throws(() => client.optionBook.encodeFillOrder(order), /cannot make a profit/, o.product);
      await assert.rejects(client.optionBook.fillOrder(order, amount), (e) => e.code === 'CHECK_FAILED' && /cannot make a profit/.test(e.message), o.product);
      assert.equal(signer.sent.length, 0);
    }
  }
});

await check('one price unit less is not refused by this rule', async () => {
  for (const o of recorded) {
    const { client, order } = await priced(o, mostPaid(o) - 1n);
    assert.ok(client.optionBook.previewFillOrder(order).numContracts > 0n, o.product);
  }
});

console.log(`# max-price: ${passed} passed`);

// Copyright (c) 2026 Thetanuts Finance. MIT License.
// SOL and BNB spreads, on the live orders of 2026-12-30: listed, sized, capped,
// and encoded with the constant referrer. Expected sizes were computed apart from
// the SDK, with decimal arithmetic from the strikes and the price:
//   width = |strike 1 - strike 2|, a whole number of dollars, so the step is 1
//   max   = 5,000 USDC batch / width * 0.9999
//   min   = 0.50 / price, rounded up
//   n5    = 5 / price, to the nearest unit;  pay5 = n5 * width

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface } from 'ethers';
import {
  OdetteClient, ODETTE_REFERRER, OPTION_BOOK_R12, USDC, MARKETS, IMPLEMENTATIONS, SPREAD_MARKETS, BUDGET_TOLERANCE_USDC,
  parseFeed, checkWhitelist, filterWhitelisted, quantum, contractsForUsdc, premiumForContracts, maxPayoutForContracts, collateralForContracts,
} from '../src/index.ts';
import { fakeChain, recordingSigner } from './helpers/fake-chain.mjs';

const fx = JSON.parse(readFileSync(new URL('./fixtures/sol-bnb-spreads.json', import.meta.url), 'utf8'));
const NOW = fx.now;
const TAKER = '0x1111111111111111111111111111111111111111';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

// Contracts and USDC, both 6 decimals. Key: market, product, strikes, price (8 decimals).
const LIVE = {
  'BNB CALL_SPREAD 450/460 859860003': { max: 499_950000n, min: 58150n, n5: 581490n, prem5: 4_999999n, pay5: 5_814900n },
  'BNB PUT_SPREAD 465/460 339355836': { max: 999_900000n, min: 147338n, n5: 1_473380n, prem5: 5_000001n, pay5: 7_366900n },
  'BNB CALL_SPREAD 450/460 776280448': { max: 499_950000n, min: 64410n, n5: 644097n, prem5: 4_999999n, pay5: 6_440970n },
  'BNB PUT_SPREAD 470/460 683594516': { max: 499_950000n, min: 73143n, n5: 731428n, prem5: 5_000001n, pay5: 7_314280n },
  'BNB CALL_SPREAD 450/460 613249985': { max: 499_950000n, min: 81533n, n5: 815328n, prem5: 4_999998n, pay5: 8_153280n },
  'BNB PUT_SPREAD 465/460 310216471': { max: 999_900000n, min: 161178n, n5: 1_611778n, prem5: 5_000000n, pay5: 8_058890n },
  'SOL CALL_SPREAD 60/61 69602294': { max: 4999_500000n, min: 718368n, n5: 7_183671n, prem5: 4_999999n, pay5: 7_183671n },
  'SOL PUT_SPREAD 62/61 79509908': { max: 4999_500000n, min: 628853n, n5: 6_288524n, prem5: 4_999999n, pay5: 6_288524n },
  'SOL CALL_SPREAD 60/61 67094921': { max: 4999_500000n, min: 745213n, n5: 7_452129n, prem5: 5_000000n, pay5: 7_452129n },
  'SOL PUT_SPREAD 62/61 71647207': { max: 4999_500000n, min: 697864n, n5: 6_978639n, prem5: 4_999999n, pay5: 6_978639n },
};
// Strikes quoted live earlier the same day. The prices here are chosen, not recorded.
const EARLIER = [
  ['SOL', 'CALL_SPREAD', [59, 60], 62_000000n, { max: 4999_500000n, min: 806452n, n5: 8_064516n, prem5: 4_999999n, pay5: 8_064516n }],
  ['SOL', 'PUT_SPREAD', [61, 60], 41_000000n, { max: 4999_500000n, min: 1_219513n, n5: 12_195122n, prem5: 5_000000n, pay5: 12_195122n }],
  ['BNB', 'CALL_SPREAD', [450, 460], 613_000000n, { max: 499_950000n, min: 81567n, n5: 815661n, prem5: 5_000001n, pay5: 8_156610n }],
  ['BNB', 'PUT_SPREAD', [470, 460], 737_000000n, { max: 499_950000n, min: 67843n, n5: 678426n, prem5: 4_999999n, pay5: 6_784260n }],
];

const keyOf = (o) => `${o.underlying} ${o.product} ${o.rawApiData.strikes.map((s) => Number(s) / 1e8).join('/')} ${o.order.price}`;

function assertSizes(o, e, label) {
  assert.deepEqual(quantum(o), { step: 1n, min: e.min, max: e.max }, label);
  const n = contractsForUsdc(o, 5_000000n);
  assert.equal(n, e.n5, label);
  assert.equal(premiumForContracts(o, n), e.prem5, label);
  assert.equal(maxPayoutForContracts(o, n), e.pay5, label);
  assert.equal(collateralForContracts(o, n), e.pay5, label); // the maker posts the whole payout
  assert.ok(premiumForContracts(o, e.min) >= 500000n && premiumForContracts(o, e.min - 1n) < 500000n, `${label}: smallest size at 0.50 USDC`);
}

const { orders: raws, malformed } = parseFeed(fx);
const { accepted } = filterWhitelisted(raws, { now: NOW });

await check('the spread markets are BTC, ETH, SOL and BNB, and no others', () => {
  assert.deepEqual([...SPREAD_MARKETS].sort(), ['BNB', 'BTC', 'ETH', 'SOL']);
});

await check('every live SOL and BNB spread is accepted, by default options', () => {
  assert.equal(malformed.length, 0);
  assert.equal(accepted.length, fx.data.orders.length);
  assert.deepEqual(accepted.map(keyOf).sort(), Object.keys(LIVE).sort());
});

await check('enableSpreads: false still hides them', () => {
  assert.equal(filterWhitelisted(raws, { now: NOW, enableSpreads: false }).accepted.length, 0);
});

await check('the same live spreads on any other Odette market are refused', () => {
  const others = Object.keys(MARKETS).filter((m) => !SPREAD_MARKETS.includes(m));
  assert.deepEqual(others.sort(), ['AVAX', 'DOGE', 'PAXG', 'XRP']);
  for (const m of others) {
    for (const raw of raws) {
      const moved = structuredClone(raw);
      moved.order.priceFeed = MARKETS[m];
      const r = checkWhitelist(moved, { now: NOW });
      assert.equal(r.ok, false, m);
      assert.equal(r.reason, 'unknown-market', m);
    }
  }
});

await check('live orders: step, minimum, maximum, 5 USDC size, premium and maximum payout', () => {
  for (const o of accepted) assertSizes(o, LIVE[keyOf(o)], keyOf(o));
});

await check('the strikes quoted earlier that day size the same way', () => {
  for (const [market, product, strikes, price, e] of EARLIER) {
    const base = accepted.find((o) => o.underlying === market && o.product === product);
    const raw = structuredClone(raws.find((r) => r.order.price === base.order.price));
    raw.order.strikes = strikes.map((s) => BigInt(s) * 100000000n);
    raw.order.price = price;
    const r = checkWhitelist(raw, { now: NOW });
    assert.ok(r.ok, `${market} ${product}: ${r.reason}`);
    assertSizes(r.order, e, `${market} ${product} ${strikes.join('/')}`);
  }
});

const chain = fakeChain({ now: NOW });
const signer = recordingSigner(chain.provider, TAKER);
const client = new OdetteClient({ provider: chain.provider, signer, fetch: async () => ({ ok: true, status: 200, json: async () => structuredClone(fx) }) });
const orders = await client.api.fetchOrders(NOW);
for (const o of orders) {
  chain.setAllowance(USDC.address, o.order.maker, OPTION_BOOK_R12, 10n ** 15n);
  chain.setBalance(USDC.address, o.order.maker, 10n ** 15n);
}
chain.setBalance(USDC.address, TAKER, 1000_000000n);
chain.setAllowance(USDC.address, TAKER, OPTION_BOOK_R12, 1000_000000n);

await check('spending cap: no budget from 0.50 to 100 USDC is overshot by more than the tolerance', () => {
  assert.equal(orders.length, accepted.length);
  for (const o of orders) {
    for (let b = 510_000n; b <= 100_000000n; b += 1_234_567n) {
      const p = client.optionBook.previewFillOrder(o, b);
      assert.ok(p.totalCollateral <= b + BUDGET_TOLERANCE_USDC, `${keyOf(o)} at ${b}: ${p.totalCollateral}`);
      assert.ok(p.totalCollateral >= 500000n, `${keyOf(o)} at ${b}: under the minimum`);
    }
  }
});

await check('0.50 USDC buys the minimum of every live spread, for at most 0.01 USDC more', () => {
  let raised = 0;
  for (const o of orders) {
    const { min } = quantum(o);
    const nearest = (2n * 500000n * 100000000n + o.order.price) / (2n * o.order.price);
    if (nearest < min) raised += 1;
    const p = client.optionBook.previewFillOrder(o, 500_000n);
    assert.equal(p.numContracts, min, keyOf(o));
    assert.ok(p.totalCollateral >= 500_000n && p.totalCollateral <= 510_000n, keyOf(o));
  }
  assert.ok(raised >= 3, 'probe: some orders must need the raise, or this proves nothing');
});

await check('under 0.50 USDC is refused', () => {
  for (const o of orders) assert.equal(contractsForUsdc(o, 490_000n), 0n, keyOf(o));
});

await check('a spread that costs its width or more is refused before signing; one unit less is accepted', async () => {
  for (const o of orders) {
    const [a, b] = o.rawApiData.strikes.map(BigInt);
    const width = a > b ? a - b : b - a;
    const priced = async (price) => {
      const body = { ...fx, data: { orders: [structuredClone(fx.data.orders.find((e) => String(e.order.price) === String(o.order.price)))] } };
      body.data.orders[0].order.price = String(price);
      const c = new OdetteClient({ provider: chain.provider, signer, fetch: async () => ({ ok: true, status: 200, json: async () => body }) });
      const [bad] = await c.api.fetchOrders(NOW);
      assert.ok(bad, 'probe order passes the whitelist');
      return [c, bad];
    };
    for (const price of [width, width * 5n]) {
      const [c, bad] = await priced(price);
      signer.sent.length = 0;
      for (const amount of [5_000000n, undefined]) {
        assert.throws(() => c.optionBook.previewFillOrder(bad, amount), (e) => e.code === 'INVALID_ORDER' && /cannot make a profit/.test(e.message));
        assert.throws(() => c.optionBook.encodeFillOrder(bad, amount), /cannot make a profit/);
      }
      await assert.rejects(c.optionBook.fillOrder(bad, 5_000000n), /cannot make a profit/);
      assert.equal(signer.sent.length, 0);
    }
    const [c, ok] = await priced(width - 1n);
    assert.ok(c.optionBook.previewFillOrder(ok, 5_000000n).numContracts > 0n);
  }
});

// The r12 fillOrder signature written out by hand, not the SDK's ABI.
const HAND = new Interface([
  'function fillOrder((address maker,uint256 orderExpiryTimestamp,address collateral,bool isCall,address priceFeed,address implementation,bool isLong,uint256 maxCollateralUsable,uint256[] strikes,uint256 expiry,uint256 price,uint256 numContracts,bytes extraOptionData) order, bytes signature, address referrer) returns (address)',
]);

await check('the transaction fillOrder builds carries the order, the size and the constant referrer (real ethers Interface)', async () => {
  for (const o of orders) {
    signer.sent.length = 0;
    await assert.rejects(client.optionBook.fillOrder(o, 5_000000n), /not sent \(test\)/, keyOf(o));
    assert.equal(signer.sent.length, 1);
    const tx = signer.sent[0];
    assert.equal(tx.to, OPTION_BOOK_R12);
    assert.equal(tx.data.slice(0, 10), '0xa4761ec1');
    const args = HAND.decodeFunctionData('fillOrder', tx.data);
    assert.equal(args.referrer, '0x94D784e81A5c8cA6E19629C73217b61a256Ea1c7');
    assert.equal(args.referrer, ODETTE_REFERRER);
    assert.equal(args.order.priceFeed, MARKETS[o.underlying]);
    assert.equal(args.order.implementation, IMPLEMENTATIONS[o.product]);
    assert.equal(args.order.isCall, o.product === 'CALL_SPREAD');
    assert.equal(args.order.isLong, false);
    assert.deepEqual(args.order.strikes.map(String), o.rawApiData.strikes.map(String));
    assert.equal(args.order.price, o.order.price);
    assert.equal(args.order.numContracts, LIVE[keyOf(o)].n5);
    assert.equal(args.signature, o.signature);
  }
});

console.log(`# sol-bnb-spreads: ${passed} passed`);

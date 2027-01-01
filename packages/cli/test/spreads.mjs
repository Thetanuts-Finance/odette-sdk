// Copyright (c) 2026 Thetanuts Finance. MIT License.
// Spreads in the CLI: listed by default, --type CALL_SPREAD / PUT_SPREAD with
// two strikes, --type CALL never picks a spread, the page's words in `label`,
// and a spread fill's calldata decoded by the REAL ethers Interface.
// Network is stubbed; nothing is sent.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Interface, Wallet } from 'ethers';
import { runCli, tempDir } from './helpers/run-cli.mjs';

const dir = tempDir();
const noCfg = ['--config', join(dir, 'absent.json')];
const ODETTE = '0x94D784e81A5c8cA6E19629C73217b61a256Ea1c7';
const CALL_SPREAD_IMPL = '0xfaeD63f7040E65b79cF0Ae29706fDc423eE249A9';
const PUT_SPREAD_IMPL = '0x02Fe0d9635e0139DBB3768a5d5Db404Fd84d9134';
// The fixture (2026-10-27T07:19:59Z) holds one USDC BTC call spread 80000/81000
// and one USDC BTC put spread 78000/77000, both expiring 1793174400.
const EXP = '1793174400';
const CS = ['--underlying', 'BTC', '--type', 'CALL_SPREAD', '--strikes', '80000,81000', '--expiry', EXP];
const PS = ['--underlying', 'BTC', '--type', 'PUT_SPREAD', '--strikes', '78000,77000', '--expiry', EXP];
const key = Wallet.createRandom().privateKey; // generated per run, never printed

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}
const json = (args, env = {}) => {
  const r = runCli([...noCfg, '-o', 'json', ...args], { env });
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};

check('orders lists both spreads by default, with the page wording in label', () => {
  const rows = json(['orders']);
  const cs = rows.find((r) => r.product === 'CALL_SPREAD');
  const ps = rows.find((r) => r.product === 'PUT_SPREAD');
  assert.ok(cs && ps, 'both spreads listed');
  assert.equal(cs.underlying, 'BTC');
  assert.equal(cs.strikes, '8000000000000,8100000000000');
  // 317.06 USD premium on a 1,000 USD width: the page prints 3.2x.
  assert.equal(cs.label, 'Above 81,000 from 80,000 · 3.2×');
  assert.equal(ps.strikes, '7800000000000,7700000000000');
  assert.equal(ps.label, 'Below 77,000 from 78,000 · 9.8×');
  // Every row has a label; vanillas and RANGER use the page's words too.
  for (const r of rows) assert.ok(typeof r.label === 'string' && r.label.length > 0, r.product);
  assert.equal(rows.find((r) => r.product === 'RANGER').label, 'Between 79,000 and 80,000 · 1.64×');
  assert.equal(rows.find((r) => r.product === 'PUT').label, 'Below 2,180');
});

check('orders --type CALL_SPREAD / PUT_SPREAD list that product only; CALL and PUT exclude spreads', () => {
  const cs = json(['orders', '--type', 'CALL_SPREAD']);
  assert.ok(cs.length >= 1 && cs.every((r) => r.product === 'CALL_SPREAD'));
  const ps = json(['orders', '--type', 'put_spread']);
  assert.ok(ps.length >= 1 && ps.every((r) => r.product === 'PUT_SPREAD'));
  assert.ok(json(['orders', '--type', 'CALL']).every((r) => r.product === 'LINEAR_CALL'));
  assert.ok(json(['orders', '--type', 'PUT']).every((r) => r.product === 'PUT'));
});

check('odette orders spread lists both spreads and nothing else, with the same rows as --type SPREAD', () => {
  const rows = json(['orders', 'spread']);
  assert.deepEqual([...new Set(rows.map((r) => r.product))].sort(), ['CALL_SPREAD', 'PUT_SPREAD']);
  assert.ok(rows.every((r) => ['BTC', 'ETH'].includes(r.underlying)));
  assert.deepEqual(json(['orders', '--type', 'SPREAD']), rows);
  assert.deepEqual(json(['orders', 'SPREADS']), rows);
});

check('a wrong orders product exits 2 and is never ignored; product and --type together exit 2', () => {
  const wrong = runCli([...noCfg, 'orders', 'spred']);
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /Invalid product "spred"/);
  const both = runCli([...noCfg, 'orders', 'spread', '--type', 'PUT']);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /Pass the product once/);
  const extra = runCli([...noCfg, 'orders', 'spread', 'extra']);
  assert.notEqual(extra.code, 0);
  assert.match(extra.stderr, /too many arguments/);
});

check('orders and preview state the minimum: RANGER about 1 USDC, spread about 0.50 USDC, PUT 0.50 USDC or more', () => {
  const rows = json(['orders']);
  const costs = (product) => rows.filter((r) => r.product === product && r.minCost !== null).map((r) => Number(r.minCost));
  assert.ok(costs('RANGER').length > 0 && costs('RANGER').every((c) => c > 0.99 && c < 1.01), `RANGER ${costs('RANGER')}`);
  assert.ok(costs('PUT_SPREAD').length > 0 && costs('PUT_SPREAD').every((c) => c >= 0.5 && c < 0.51), `PUT_SPREAD ${costs('PUT_SPREAD')}`);
  assert.ok(costs('PUT').length > 0 && costs('PUT').every((c) => c >= 0.5), `PUT ${costs('PUT')}`);
  assert.ok(rows.filter((r) => r.product === 'RANGER' && r.maxCost !== null).every((r) => Number(r.maxCost) <= 100.01));
  const p = json(['preview', ...CS, '--collateral', '5']);
  assert.ok(Number(p.minCost) >= 0.5 && Number(p.minCost) < 0.51);
  assert.match(p.label, /Above 81,000 from 80,000/);
  assert.ok(typeof p.breakeven === 'number');
});

check('--collateral under the minimum: exit 2, a clear message per product, nothing sent', () => {
  const low = (args, amount) => runCli([...noCfg, ...args, '--collateral', amount]);
  const spread = low(['preview', ...CS], '0.3');
  assert.equal(spread.code, 2, spread.stderr);
  assert.match(spread.stderr, /0\.3 USDC is below the minimum for this order\. The smallest fill costs 0\.5\d* USDC\. A spread starts at 0\.50 USDC\. Use 0\.5\d? USDC or more\./);
  const ranger = low(['preview', '--underlying', 'BTC', '--type', 'RANGER', '--strikes', '78500,79000,80000,80500', '--expiry', EXP], '0.6');
  assert.equal(ranger.code, 2, ranger.stderr);
  assert.match(ranger.stderr, /0\.6 USDC is below the minimum for this order\. .*A RANGER starts at 1 USDC\. Use 1(\.\d+)? USDC or more\./);
  const zero = low(['preview', ...CS], '0');
  assert.equal(zero.code, 2, zero.stderr);
  assert.match(zero.stderr, /below the minimum for this order/);
  const negative = low(['preview', ...CS], '-1');
  assert.equal(negative.code, 2, negative.stderr);
  assert.match(negative.stderr, /--collateral must not be negative\. Got -1\./);
  assert.doesNotMatch(negative.stderr, /1000000/);
  // fill refuses before any approval or send, with the same message.
  const sentFile = join(tempDir(), 'sent.json');
  const fill = runCli([...noCfg, '--yes', 'fill', ...CS, '--collateral', '0.3'], { env: { ODETTE_PRIVATE_KEY: key, STUB_SENT_FILE: sentFile } });
  assert.equal(fill.code, 2, fill.stderr);
  assert.match(fill.stderr, /A spread starts at 0\.50 USDC/);
  assert.doesNotMatch(fill.stderr, /Approv/);
  assert.equal(existsSync(sentFile), false);
  // The amount the message suggests works.
  const suggested = spread.stderr.match(/Use (\d+(?:\.\d+)?) USDC or more/)[1];
  assert.equal(low(['preview', ...CS], suggested).code, 0);
});

check('orders table shows the spread ticker and label', () => {
  const r = runCli([...noCfg, 'orders', '--type', 'CALL_SPREAD']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /BTC-28OCT26-80000\/81000-CALL_SPREAD/);
  assert.match(r.stdout, /Above 81,000 from 80,000/);
});

check('preview --type CALL_SPREAD: max payout is the width per contract, breakeven is strike + premium', () => {
  const p = json(['preview', ...CS, '--collateral', '5']);
  assert.equal(p.product, 'CALL_SPREAD');
  assert.equal(p.referrer, ODETTE);
  assert.deepEqual(p.strikes.map(String), ['8000000000000', '8100000000000']);
  // 1,000 USD width: payout = numContracts x 1000 (6 dp), and that is what the maker posts.
  assert.equal(BigInt(p.maxPayout), (BigInt(p.numContracts) * 1000_00000000n) / 100000000n);
  assert.equal(BigInt(p.makerCollateral), BigInt(p.maxPayout));
  // The page rounds to nearest, so the premium can pass the amount by under one contract unit.
  assert.ok(BigInt(p.totalCollateral) <= 5_001000n);
  assert.ok(BigInt(p.totalCollateral) >= 4_999000n);
  const t = runCli([...noCfg, 'preview', ...CS, '--collateral', '5']);
  assert.equal(t.code, 0, t.stderr);
  assert.match(t.stdout, /label\s+.*Above 81,000 from 80,000/);
  assert.match(t.stdout, /breakeven\s+.*\$80,317\.06/);
});

check('preview --type PUT_SPREAD with strikes in either order', () => {
  const a = json(['preview', ...PS]);
  assert.equal(a.product, 'PUT_SPREAD');
  const b = json(['preview', '--underlying', 'BTC', '--type', 'PUT_SPREAD', '--strikes', '77000,78000', '--expiry', EXP]);
  assert.deepEqual(b.strikes, a.strikes);
});

check('--type CALL with two strikes is a usage error that points at CALL_SPREAD (exit 2)', () => {
  const r = runCli([...noCfg, 'preview', '--underlying', 'BTC', '--type', 'CALL', '--strikes', '80000,81000', '--expiry', EXP]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--type CALL needs 1 strike/);
  assert.match(r.stderr, /pass --type CALL_SPREAD/);
});

check('--type CALL_SPREAD with one strike is a usage error (exit 2)', () => {
  const r = runCli([...noCfg, 'preview', '--underlying', 'BTC', '--type', 'CALL_SPREAD', '--strike', '80000', '--expiry', EXP]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--type CALL_SPREAD needs 2 strikes/);
});

check('--type CALL --strike 80000 does not pick the 80000/81000 call spread (exit 4, no match)', () => {
  const r = runCli([...noCfg, 'preview', '--underlying', 'BTC', '--type', 'CALL', '--strike', '80000', '--expiry', EXP]);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /No live order matches underlying=BTC type=CALL/);
});

check('max-contracts on both spreads: exit 0 and a positive size', () => {
  for (const sel of [CS, PS]) {
    const m = json(['max-contracts', ...sel]);
    assert.ok(BigInt(m.maxContracts) > 0n);
  }
});

check('check --type CALL --strike 81000 reports the call spread as a structure match', () => {
  const c = json(['check', '--underlying', 'BTC', '--type', 'CALL', '--strike', '81000', '--expiry', EXP, '--direction', 'buy']);
  const m = c.structureMatches.find((s) => s.structure === 'CALL_SPREAD');
  assert.ok(m, JSON.stringify(c.structureMatches));
  assert.deepEqual(m.strikes, [80000, 81000]);
});

check('check: the command it suggests for a structure runs, for CALL_SPREAD, PUT_SPREAD and RANGER', () => {
  const seen = new Set();
  for (const [type, strike] of [['CALL', '81000'], ['PUT', '77000'], ['CALL', '79000'], ['PUT', '79000']]) {
    const c = json(['check', '--underlying', 'BTC', '--type', type, '--strike', strike, '--expiry', EXP, '--direction', 'buy']);
    for (const m of c.structureMatches) {
      assert.equal(m.nextStepIsCommand, true);
      const args = m.nextStep.replace('<amount>', '5').split(' ');
      assert.equal(args.shift(), 'odette');
      const p = json(args);
      assert.equal(p.product, m.structure);
      assert.deepEqual(p.strikes.map((s) => Number(s) / 1e8), m.strikes);
      seen.add(p.product);
    }
  }
  assert.deepEqual([...seen].sort(), ['CALL_SPREAD', 'PUT_SPREAD', 'RANGER']);
});

check('fill --dry-run of a spread: the real encoder puts the spread implementation, both strikes and ODETTE_REFERRER in calldata', () => {
  const hand = new Interface([
    'function fillOrder((address maker,uint256 orderExpiryTimestamp,address collateral,bool isCall,address priceFeed,address implementation,bool isLong,uint256 maxCollateralUsable,uint256[] strikes,uint256 expiry,uint256 price,uint256 numContracts,bytes extraOptionData) order, bytes signature, address referrer) returns (address)',
  ]);
  for (const [sel, impl, strikes, isCall] of [
    [CS, CALL_SPREAD_IMPL, ['8000000000000', '8100000000000'], true],
    [PS, PUT_SPREAD_IMPL, ['7800000000000', '7700000000000'], false],
  ]) {
    const j = json(['--dry-run', 'fill', ...sel, '--collateral', '5'], { ODETTE_PRIVATE_KEY: key });
    assert.equal(j.dryRun, true);
    assert.equal(j.referrer, ODETTE);
    assert.equal(j.fill.data.slice(0, 10), '0xa4761ec1');
    const args = hand.decodeFunctionData('fillOrder', j.fill.data);
    assert.equal(args.referrer, ODETTE);
    assert.equal(args.order.implementation.toLowerCase(), impl.toLowerCase());
    assert.deepEqual(args.order.strikes.map(String), strikes);
    assert.equal(args.order.isCall, isCall);
    assert.equal(args.order.isLong, false);
    assert.ok(args.order.numContracts > 0n);
    // Premium is the 5 USDC amount, to within one contract unit: the page rounds to nearest.
    const premium = (args.order.price * args.order.numContracts) / 100000000n;
    assert.ok(premium >= 4_999000n && premium <= 5_001000n, `premium ${premium}`);
    assert.equal(j.preview.product, sel === CS ? 'CALL_SPREAD' : 'PUT_SPREAD');
  }
});

check('--order-index is consistent with the orders list, spreads included', () => {
  const rows = json(['orders']);
  const cs = rows.find((r) => r.product === 'CALL_SPREAD');
  const p = json(['preview', '--order-index', String(cs.index)]);
  assert.equal(p.product, 'CALL_SPREAD');
  assert.deepEqual(p.strikes.map(String), cs.strikes.split(','));
});

check('SOL and BNB spreads: listed, previewed and encoded with ODETTE_REFERRER', () => {
  // The live orders of 2026-12-30, moved back 64 whole days to the stub's clock.
  const feed = JSON.parse(readFileSync(new URL('../../sdk/test/fixtures/sol-bnb-spreads.json', import.meta.url), 'utf8'));
  for (const e of feed.data.orders) {
    e.order.expiry -= 64 * 86400;
    e.order.orderExpiryTimestamp = 1793085599 + 600;
  }
  const STUB_FEED_FILE = join(dir, 'sol-bnb.json');
  writeFileSync(STUB_FEED_FILE, JSON.stringify(feed));
  const rows = json(['orders', 'spread'], { STUB_FEED_FILE });
  assert.equal(rows.length, feed.data.orders.length);
  assert.deepEqual([...new Set(rows.map((r) => r.underlying))].sort(), ['BNB', 'SOL']);
  assert.ok(json(['orders', 'spread', '--underlying', 'sol'], { STUB_FEED_FILE }).every((r) => r.underlying === 'SOL'));

  const hand = new Interface([
    'function fillOrder((address maker,uint256 orderExpiryTimestamp,address collateral,bool isCall,address priceFeed,address implementation,bool isLong,uint256 maxCollateralUsable,uint256[] strikes,uint256 expiry,uint256 price,uint256 numContracts,bytes extraOptionData) order, bytes signature, address referrer) returns (address)',
  ]);
  // Sizes for 5 USDC worked out apart from the SDK: 5 / price, to the nearest unit.
  for (const [market, type, strikes, label, contracts, payout] of [
    ['SOL', 'CALL_SPREAD', '60,61', /^Above 61 from 60/, 7_183671n, 7_183671n],
    ['BNB', 'PUT_SPREAD', '465,460', /^Below 460 from 465/, 1_473380n, 7_366900n],
  ]) {
    const sel = ['--underlying', market, '--type', type, '--strikes', strikes, '--expiry', EXP, '--collateral', '5'];
    const p = json(['preview', ...sel], { STUB_FEED_FILE });
    assert.match(p.label, label);
    assert.equal(BigInt(p.numContracts), contracts);
    assert.equal(BigInt(p.maxPayout), payout);
    const j = json(['--dry-run', 'fill', ...sel], { STUB_FEED_FILE, ODETTE_PRIVATE_KEY: key });
    const args = hand.decodeFunctionData('fillOrder', j.fill.data);
    assert.equal(args.referrer, ODETTE);
    assert.equal(args.order.numContracts, contracts);
    assert.deepEqual(args.order.strikes.map(String), strikes.split(',').map((x) => `${x}00000000`));
  }
});

check('fill --yes refuses a spread that costs more than it can pay, before any approval or send', () => {
  const feed = JSON.parse(readFileSync(new URL('../../sdk/test/fixtures/sol-bnb-spreads.json', import.meta.url), 'utf8'));
  const [e] = feed.data.orders.filter((x) => x.order.strikes[0] === 6000000000);
  e.order.expiry = Number(EXP);
  e.order.orderExpiryTimestamp = 1793085599 + 600;
  e.order.price = '500000000'; // 5 USD for a 1 USD width
  feed.data.orders = [e];
  const STUB_FEED_FILE = join(dir, 'overpriced.json');
  writeFileSync(STUB_FEED_FILE, JSON.stringify(feed));
  const STUB_SENT_FILE = join(dir, 'overpriced-sent.json');
  const r = runCli([...noCfg, '--yes', 'fill', '--underlying', 'SOL', '--type', 'CALL_SPREAD', '--strikes', '60,61', '--expiry', EXP, '--collateral', '5'],
    { env: { ODETTE_PRIVATE_KEY: key, STUB_FEED_FILE, STUB_SENT_FILE, STUB_TAKER_ALLOWANCE: '1000000000' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /cannot make a profit/);
  assert.doesNotMatch(r.stdout + r.stderr, /Approv/);
  assert.equal(existsSync(STUB_SENT_FILE), false);
  assert.equal(runCli([...noCfg, 'orders', 'spread'], { env: { STUB_FEED_FILE } }).code, 0); // the list still works
});

console.log(`# spreads: ${passed} passed`);

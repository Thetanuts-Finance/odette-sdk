// Copyright (c) 2026 Thetanuts Finance. MIT License.
//
// The drift gate's spread market rule: only the known, dated difference with
// odette.fi is a warning. Every other difference still fails.

import assert from 'node:assert/strict';
import { SPREAD_MARKETS } from '@odette-fi/sdk';
import { compareSpreadMarkets } from '../../../scripts/spread-market-drift.mjs';

const BEFORE = new Date('2027-01-14T23:59:59Z');
const AFTER = new Date('2027-01-15T00:00:00Z');
const line = (list) => `    if (![${list}].includes(CONFIG.getUnderlyingAsset(order.priceFeed))) return false;`;
const config = (list, extra = '') => `const A = 1;\nfunction isSpreadOrder(order) {\n${line(list)}\n${extra}    return true;\n}\n`;
const verdict = (cfg, now = BEFORE, ours = SPREAD_MARKETS) => compareSpreadMarkets(cfg, ours, now).verdict;

const OLD = "'BTC', 'ETH'";
const ALL = "'BTC', 'ETH', 'SOL', 'BNB'";

// The same four markets match, before and after the date.
assert.equal(verdict(config(ALL)), 'ok');
assert.equal(verdict(config(ALL), AFTER), 'ok');

// The known difference warns until the date, then fails.
assert.equal(verdict(config(OLD)), 'warn');
assert.equal(verdict(config(OLD), AFTER), 'fail');

// Any other list fails before the date too.
for (const list of ["'BTC'", "'ETH'", "'BTC', 'ETH', 'SOL'", "'BTC', 'ETH', 'XRP'", "'BTC', 'ETH', 'ETH'", `${ALL}, 'XRP'`, '']) {
  assert.equal(verdict(config(list)), 'fail', `[${list}]`);
}
// So does any other list of ours.
assert.equal(verdict(config(OLD), BEFORE, ['BTC', 'ETH', 'SOL']), 'fail');
assert.equal(verdict(config(OLD), BEFORE, [...SPREAD_MARKETS, 'XRP']), 'fail');

// A rule that is not one plain list fails, even when the old list is in it.
const unreadable = {
  empty: '',
  'no rule': 'const A = 1;\n',
  'commented out': config(OLD).replace('    if (!', '    // if (!'),
  'two functions': config(OLD) + config(OLD),
  reassigned: `${config(OLD)}isSpreadOrder = () => true;\n`,
  'second market test': config(OLD, "    if (CONFIG.getUnderlyingAsset(order.priceFeed) === 'BTC') return false;\n"),
};
for (const [name, cfg] of Object.entries(unreadable)) assert.equal(verdict(cfg), 'fail', name);

console.log('spread-market-drift: ok');

// Copyright (c) 2026 Thetanuts Finance. MIT License.
//
// Compares isSpreadOrder's market list in Odette's config.js with ours, for
// scripts/check-drift.mjs. Text in, verdict out: nothing is fetched or executed.

// SOL and BNB spreads ship on npm before odette.fi shows them. Until this date
// that one difference, exactly these two lists, is a warning and not a failure.
// After it, the difference blocks a publish again. Delete this once odette.fi
// lists all four markets.
const AHEAD_OF_PAGE = { page: 'BTC,ETH', ours: 'BNB,BTC,ETH,SOL', until: '2027-01-15T00:00:00Z' };

/** The page's spread markets, sorted and joined by commas, or undefined when the rule is not one plain list. */
function pageSpreadMarkets(cfg) {
  // Comments are dropped from the whole file first. There must be one
  // isSpreadOrder, never reassigned, whose only market test is one plain list.
  // Any other shape is a FAIL, so a person looks at it.
  const code = cfg.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const oneRule = (code.match(/function\s+isSpreadOrder\b/g) ?? []).length === 1 && !/\bisSpreadOrder\s*=(?!=)/.test(code);
  const at = code.indexOf('function isSpreadOrder(');
  const body = oneRule && at >= 0 ? code.slice(at, code.indexOf('\n}', at)) : '';
  const oneTest = (body.match(/getUnderlyingAsset/g) ?? []).length === 1;
  const rule = /if\s*\(\s*!\s*\[([^\]]*)\]\s*\.includes\(\s*CONFIG\.getUnderlyingAsset\(\s*order\.priceFeed\s*\)\s*\)\s*\)\s*return false;/;
  const list = oneTest ? rule.exec(body)?.[1] : undefined;
  if (list === undefined) return undefined;
  return [...list.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]).sort().join(',');
}

/** { verdict: 'ok' | 'warn' | 'fail', detail } for the page's config.js text and our market list. */
export function compareSpreadMarkets(cfg, markets, now = new Date()) {
  const page = pageSpreadMarkets(cfg);
  const ours = [...markets].sort().join(',');
  const detail = `[${page ?? 'not found'}] vs [${ours}]`;
  if (page !== undefined && page === ours) return { verdict: 'ok', detail };
  if (page === AHEAD_OF_PAGE.page && ours === AHEAD_OF_PAGE.ours && now < new Date(AHEAD_OF_PAGE.until)) {
    return { verdict: 'warn', detail: `${detail}, allowed until ${AHEAD_OF_PAGE.until}` };
  }
  return { verdict: 'fail', detail };
}

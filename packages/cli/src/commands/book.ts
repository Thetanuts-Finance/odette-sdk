// Adapted from thetanuts-sdk cli/src/commands/book.ts at 9e72aef1ab5c008ccc92352fa5048bd08c452ede.
// MIT License, Copyright (c) 2026 Thetanuts Finance.
// Changes:
// - Commands are top level: `odette orders|check|preview|max-contracts|fill`.
// - The payout block and --scenarios are dropped: upstream labels every
//   4-strike order CALL_CONDOR, which gives a wrong payout for RANGER.
// - No zero-referrer warning: the referrer is always ODETTE_REFERRER.
// - fill runs the SDK pre-send checks before any prompt; --dry-run reports them.
// - fill checks the referrer the chain recorded in OrderFilled.
// - The post-confirm re-fetch matches the same instrument, not the same
//   signature (Odette re-signs about once a minute), and re-confirms changed
//   terms. Upstream's partial-fill guard is removed: it could not fire, and
//   the SDK reads amountFilled and maker funding from chain before sending.
// - --approve-amount takes exact|max|<n>; an amount below the premium is a
//   usage error. With --collateral, the default approval is that budget.
// - check accepts --direction buy only (the CLI never sells or closes).
// - --strike(s), --expiry, --min-expiry, --order-index and --size must be whole
//   numbers (upstream parseFloat/parseInt accepted trailing junk).
// - fill --yes requires --collateral (no unattended max-size buy); an empty or
//   malformed --collateral is a usage error, never "no budget".
// - --type also takes RANGER and LINEAR_CALL; orders filters by product (a RANGER
//   has isCall=true on chain but is not a call). JSON rows carry product and
//   underlying. preview shows premium and maxPayout.
// - fill prints the tx hash at broadcast, before the receipt.
// - --type also takes CALL_SPREAD and PUT_SPREAD (two --strikes: strike, cap).
//   The selector matches by product, so --type CALL never picks a spread.
//   Rows and previews carry `label`, the words the Odette app uses for the order.
import type { Command } from 'commander';
import { Interface, MaxUint256 } from 'ethers';
import {
  BUDGET_TOLERANCE_USDC,
  ODETTE_REFERRER,
  OPTION_BOOK_ABI,
  maxContracts,
  minContracts,
  premiumForContracts,
  type CheckResult,
  type OdetteOrder as OrderWithSignature,
} from '@odette-fi/sdk';
import { getGlobalOpts } from '../options.js';
import { getClient, requireSigner, type GetClientResult } from '../client.js';
import { render, renderError, buildTxReceiptPayload, fetchEthUsdSafe } from '../output.js';
import { confirm } from '../confirm.js';
import {
  formatTicker,
  formatStructureTicker,
  formatStrikeUsd,
  formatUsd,
  formatExpiry,
  formatPageLabel,
  tokenSymbolByAddress,
  underlyingSymbolByPriceFeed,
} from '../format.js';
import {
  ORDER_PRICE_DECIMALS,
  bookOrderIneligibility,
  cashSettledImplementationSet,
  isEligibleBookOrder,
  type BookEligibilityPolicy,
} from '../bookEligibility.js';
import { bookPremiumCeiling, withActualBookPremium } from '../bookPreview.js';
import { findSameInstrument } from '../bookOrderIdentity.js';
import { findMatchingOrders, resolvePriceFeed } from '../bookMatch.js';
import {
  computeCheckResult,
  type CheckParams,
  type CheckResultCore,
} from '../bookCheck.js';

// ---------------------------------------------------------------------------
// Helpers — kept module-local; do not export
// ---------------------------------------------------------------------------

type Globals = ReturnType<typeof getGlobalOpts>;

interface RenderOpts {
  output?: 'table' | 'json' | 'csv' | 'yaml';
  noColor?: boolean;
  jsonErrors?: boolean;
}

function renderOpts(opts: Globals): RenderOpts {
  return {
    output: opts.output,
    noColor: !opts.color,
    jsonErrors: Boolean(opts.jsonErrors),
  };
}

function eligibilityPolicy(
  client: GetClientResult['client'],
  direction: 'buy' | 'sell' = 'buy'
): BookEligibilityPolicy {
  const usdc = client.chainConfig.tokens.USDC;
  if (!usdc) throw new Error('USDC is missing from the active chain configuration.');
  return {
    usdcAddress: usdc.address,
    cashSettledImplementations: cashSettledImplementationSet(
      client.chainConfig.implementations
    ),
    now: Math.floor(Date.now() / 1000),
    direction,
  };
}

function eligibleOrders(
  orders: OrderWithSignature[],
  client: GetClientResult['client'],
  direction: 'buy' | 'sell' = 'buy'
): OrderWithSignature[] {
  const policy = eligibilityPolicy(client, direction);
  return orders.filter((order) => isEligibleBookOrder(order, policy));
}

function assertEligibleOrder(
  order: OrderWithSignature,
  client: GetClientResult['client'],
  direction: 'buy' | 'sell' = 'buy'
): void {
  const reason = bookOrderIneligibility(order, eligibilityPolicy(client, direction));
  if (reason) {
    throw new Error(
      `Order is not eligible for a cash-settled USDC ${direction}: ${reason}. ` +
        'Run `odette orders` and select one of the displayed orders.'
    );
  }
}

function previewBookFill(
  client: GetClientResult['client'],
  order: OrderWithSignature,
  collateralAmount?: bigint
) {
  return withActualBookPremium(
    client.optionBook.previewFillOrder(order, collateralAmount)
  );
}

/**
 * Per-invocation order cache so the same CLI run doesn't refetch when a command
 * needs the orders list more than once (e.g. fill: preview, then encode/send)
 */
let _ordersCache: OrderWithSignature[] | null = null;
async function fetchOrdersOnce(
  client: GetClientResult['client']
): Promise<OrderWithSignature[]> {
  if (_ordersCache) return _ordersCache;
  _ordersCache = await client.api.fetchOrders();
  return _ordersCache;
}

/**
 * Force-refetch live orders, bypassing the cache. Used by `book fill` right
 * before broadcast to close the staleness window between confirm prompt and
 * tx submission — mirrors the dApp's 30s React Query refetch behaviour
 * (see thetanuts-1840 audit, `useOrders.ts`).
 */
async function fetchOrdersFresh(
  client: GetClientResult['client']
): Promise<OrderWithSignature[]> {
  const fresh = await client.api.fetchOrders();
  _ordersCache = fresh;
  return fresh;
}

interface ReceiptLogLike {
  address: string;
  topics: readonly string[];
  data: string;
}

/** Extract the option created by OptionBook.fillOrder from the mined receipt. */
function extractOrderFilledEvent(
  receipt: { logs: readonly ReceiptLogLike[] },
  optionBookAddress: string
): Record<string, unknown> | null {
  const iface = new Interface(OPTION_BOOK_ABI);
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== optionBookAddress.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed || parsed.name !== 'OrderFilled') continue;
      return {
        optionAddress: String(parsed.args['optionAddress']),
        buyer: String(parsed.args['buyer']),
        seller: String(parsed.args['seller']),
        premiumAmountRaw: BigInt(parsed.args['premiumAmount']).toString(),
        feeCollectedRaw: BigInt(parsed.args['feeCollected']).toString(),
        // Surfaced so a fill can be audited for referral attribution without
        // decoding the receipt on a block explorer.
        referrer: String(parsed.args['referrer']),
        referralFeePaidRaw: BigInt(parsed.args['referralFeePaid']).toString(),
        sellerWasMaker: Boolean(parsed.args['sellerWasMaker']),
      };
    } catch {
      // Ignore unrelated/malformed logs; receipt success must still render.
    }
  }
  return null;
}

function tickerForOrder(
  order: OrderWithSignature,
  client: GetClientResult['client']
): string | undefined {
  const raw = order.rawApiData;
  if (!raw || raw.strikes.length === 0) return undefined;
  const underlying = underlyingSymbolByPriceFeed(
    raw.priceFeed,
    client.chainConfig.priceFeeds
  );
  if (!underlying) return undefined;
  return formatStructureTicker(
    underlying,
    Number(order.order.expiry),
    raw.strikes.map((strike) => Number(strike) / 1e8),
    raw.isCall ? 'CALL' : 'PUT',
    client.chainConfig.optionImplementations[raw.implementation.toLowerCase()]?.name
  );
}

/** The products `--type` accepts, and how many strikes each one has. */
const TYPE_FLAG: Record<string, { product: OrderWithSignature['product']; strikes: number }> = {
  PUT: { product: 'PUT', strikes: 1 },
  CALL: { product: 'LINEAR_CALL', strikes: 1 },
  LINEAR_CALL: { product: 'LINEAR_CALL', strikes: 1 },
  RANGER: { product: 'RANGER', strikes: 4 },
  CALL_SPREAD: { product: 'CALL_SPREAD', strikes: 2 },
  PUT_SPREAD: { product: 'PUT_SPREAD', strikes: 2 },
};
const TYPE_HELP = 'PUT, CALL, RANGER, CALL_SPREAD or PUT_SPREAD';
const COLLATERAL_HELP =
  'USDC amount to spend on premium. Minimum: RANGER 1 USDC, spread 0.50 USDC, PUT or CALL a whole percent of the order (0.50 USDC or more). RANGER maximum: 100 USDC. `orders` and `preview` show minCost for each order.';

/** The products `odette orders <product>` and `orders --type` can list. SPREAD is both spreads. */
function listedProducts(input: string): ReadonlySet<OrderWithSignature['product']> | null {
  const upper = input.toUpperCase();
  if (upper === 'SPREAD' || upper === 'SPREADS') return new Set(['CALL_SPREAD', 'PUT_SPREAD']);
  const flag = TYPE_FLAG[upper];
  return flag ? new Set([flag.product]) : null;
}

/** USDC with 6 decimals as plain text: 500001n -> "0.500001". */
function usdcText(amount: bigint): string {
  const fraction = (amount % 1_000000n).toString().padStart(6, '0');
  return `${amount / 1_000000n}.${fraction}`;
}

/** Least and most this order costs on the page's ticket, in USDC. null: too small to trade. */
function costRange(order: OrderWithSignature): { minCost: string | null; maxCost: string | null } {
  const min = minContracts(order);
  if (min === null) return { minCost: null, maxCost: null };
  return {
    minCost: usdcText(premiumForContracts(order, min)),
    maxCost: usdcText(premiumForContracts(order, maxContracts(order))),
  };
}

/** The page's words and limits, for JSON output of a preview. */
function previewFacts(order: OrderWithSignature): Record<string, unknown> {
  const strikes = (order.rawApiData?.strikes ?? []).map((s) => Number(s) / 1e8);
  const premium = Number(order.order.price) / 10 ** ORDER_PRICE_DECIMALS;
  const breakeven =
    order.product === 'RANGER' || strikes.length === 0
      ? undefined
      : order.rawApiData?.isCall
        ? strikes[0]! + premium
        : strikes[0]! - premium;
  return { label: pageLabel(order), ...costRange(order), ...(breakeven !== undefined ? { breakeven } : {}) };
}

/** The order in the words the Odette app uses for it (format.ts formatPageLabel). */
function pageLabel(order: OrderWithSignature): string {
  const strikesUsd = (order.rawApiData?.strikes ?? []).map((s) => Number(s) / 1e8);
  return formatPageLabel(
    order.product,
    strikesUsd,
    order.rawApiData?.isCall ?? false,
    Number(order.order.price) / 10 ** ORDER_PRICE_DECIMALS
  );
}

/**
 * Parse a flag value strictly: the whole string must be a number. parseFloat
 * and parseInt ignore trailing junk, so `--strike 2180x0` used to read as 2180
 * and `--expiry 1793174400oops` as a valid expiry. Returns NaN when invalid.
 */
function strictNumber(value: string | undefined): number {
  const s = (value ?? '').trim();
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : Number.NaN;
}

function strictInt(value: string | undefined): number {
  const s = (value ?? '').trim();
  return /^\d+$/.test(s) ? Number(s) : Number.NaN;
}

function resolveOrderByIndex(
  orders: OrderWithSignature[],
  rawIndex: string | number | undefined
): OrderWithSignature {
  if (rawIndex === undefined || rawIndex === null || rawIndex === '') {
    throw new Error('--order-index is required');
  }
  if (typeof rawIndex === 'string' && rawIndex.startsWith('--')) {
    throw new Error(
      `Invalid --order-index: "${rawIndex}" looks like a flag, not a number. ` +
        'Did the value resolve to empty (e.g. an unset shell variable like $INDEX)?'
    );
  }
  const idx = typeof rawIndex === 'number' ? rawIndex : strictInt(String(rawIndex));
  if (Number.isNaN(idx) || idx < 0) {
    throw new Error(`Invalid --order-index: ${rawIndex}`);
  }
  if (idx >= orders.length) {
    throw new Error(
      `Order index ${idx} out of range. Live orderbook has ${orders.length} order(s) (valid range: 0..${orders.length - 1}).`
    );
  }
  return orders[idx]!;
}

/**
 * Compute the collateral amount (in raw token units) the user wants to spend
 * on a fill.
 *   --collateral <human>           e.g. 10 USDC -> 10 * 10^decimals
 *
 * Returns `undefined` when the flag wasn't passed; the SDK then fills max.
 * Number-of-contracts is computed automatically by the SDK from this amount
 * and the order's price-per-contract.
 */
function computeCollateralAmount(
  order: OrderWithSignature,
  client: GetClientResult['client'],
  flags: { collateral?: string }
): bigint | undefined {
  if (flags.collateral === undefined) return undefined;
  // An explicitly empty value (`--collateral "$BUDGET"` with BUDGET unset) is
  // NOT "no budget": upstream read it as omitted and filled the maximum size.
  const usage = (message: string) => Object.assign(new Error(message), { exitCode: 2 });
  if (flags.collateral.trim() === '') {
    throw usage('--collateral is empty. Pass the USDC amount to spend, for example --collateral 5.');
  }
  const decimals = collateralDecimalsFromOrder(order, client);
  let amount: bigint;
  try {
    amount = client.utils.toBigInt(flags.collateral, decimals);
  } catch {
    throw usage(`Invalid --collateral "${flags.collateral}". Pass a USDC amount, for example 5 or 2.5.`);
  }
  if (amount < 0n) {
    throw usage(`--collateral must not be negative. Got ${flags.collateral}. Pass a USDC amount, for example 5 or 2.5.`);
  }
  // Too small an amount is a usage error (exit 2), caught before any prompt or
  // approval. The SDK's message names the minimum and an amount that works.
  try {
    client.optionBook.previewFillOrder(order, amount);
  } catch (err) {
    if ((err as { code?: string }).code === 'INVALID_PARAMS') throw usage((err as Error).message);
    throw err;
  }
  return amount;
}

function collateralDecimalsFromOrder(
  order: OrderWithSignature,
  client: GetClientResult['client']
): number {
  const addr = order.rawApiData?.collateral?.toLowerCase();
  if (!addr) {
    throw new Error(
      'preview: order is missing rawApiData.collateral. Cannot determine ' +
        'decimal scale — refusing to fall back to 6-decimal default (TNU-AUDIT-0080).',
    );
  }
  for (const cfg of Object.values(client.chainConfig.tokens)) {
    if (cfg.address.toLowerCase() === addr) return cfg.decimals;
  }
  // Fail loudly instead of silently rendering at 6-decimal — a future order with
  // an unknown collateral token would otherwise mislead the trader.
  throw new Error(
    `preview: unknown collateral token ${addr}. ` +
      'Add it to client.chainConfig.tokens before previewing (TNU-AUDIT-0080).',
  );
}

function summarizeOrder(
  order: OrderWithSignature,
  index?: number
): Record<string, unknown> {
  const strikes = order.rawApiData?.strikes ?? [];
  return {
    ...(index !== undefined ? { index } : {}),
    product: order.product,
    underlying: order.underlying,
    label: pageLabel(order),
    ...costRange(order),
    maker: order.order.maker,
    isCall: order.rawApiData?.isCall,
    isLong: order.rawApiData?.isLong,
    strikes: strikes.length ? strikes.join(',') : undefined,
    pricePerContract: order.order.price.toString(),
    expiry: order.order.expiry.toString(),
    availableAmount: order.availableAmount.toString(),
    collateral: order.rawApiData?.collateral,
    implementation: order.rawApiData?.implementation,
    settlement: 'cash',
    orderExpiryTimestamp: order.rawApiData?.orderExpiryTimestamp,
  };
}

/**
 * Table-mode rendering of an order: replaces raw on-chain decimals with
 * humanized columns. JSON output continues to call `summarizeOrder` so
 * scripted consumers see the same byte-stable raw values as before.
 *
 * Columns: index | maker | ticker | strike | premium | expiry | available
 * Plus a derived collateralSymbol when we can resolve it.
 */
function summarizeOrderHuman(
  order: OrderWithSignature,
  client: GetClientResult['client'],
  index?: number
): Record<string, unknown> {
  const rawStrikes = order.rawApiData?.strikes ?? [];
  const strikesUsd = rawStrikes.map((s) => Number(s) / 1e8);
  const isCall = order.rawApiData?.isCall ?? true;
  const type: 'PUT' | 'CALL' = isCall ? 'CALL' : 'PUT';
  const expiry = Number(order.order.expiry);
  const underlyingSym =
    underlyingSymbolByPriceFeed(order.rawApiData?.priceFeed, client.chainConfig.priceFeeds) ??
    'UNKNOWN';
  // TNU-AUDIT-0054: previously hardcoded /1e6, which mis-rendered premiums
  // by 100x against the SDK's 8-decimal pricing convention. Derive scale from
  // the order's collateral token so the table matches what `book check` and
  // `humanizePreview` show pre-broadcast.
  const collDec = collateralDecimalsFromOrder(order, client);
  const priceScale = 10 ** ORDER_PRICE_DECIMALS;
  const collScale = 10 ** collDec;
  const premiumHuman = Number(order.order.price) / priceScale;
  const availableHuman = Number(order.availableAmount) / collScale;
  const collSym =
    tokenSymbolByAddress(order.rawApiData?.collateral, client.chainConfig.tokens) ?? 'UNKNOWN';
  const implAddress = order.rawApiData?.implementation?.toLowerCase();
  const implementation = implAddress
    ? client.chainConfig.optionImplementations[implAddress]?.name ?? implAddress
    : 'UNKNOWN';

  return {
    ...(index !== undefined ? { index } : {}),
    maker: order.order.maker,
    ticker: formatStructureTicker(
      underlyingSym,
      expiry,
      strikesUsd,
      type,
      implAddress ? client.chainConfig.optionImplementations[implAddress]?.name : undefined
    ),
    label: pageLabel(order),
    strike: formatStrikeUsd(strikesUsd),
    premium: formatUsd(premiumHuman),
    minCost: costRange(order).minCost === null ? 'too small' : `$${Number(costRange(order).minCost).toFixed(2)}`,
    expiry: formatExpiry(expiry),
    available: formatUsd(availableHuman),
    collateralSymbol: collSym,
    implementation,
    settlement: 'cash',
  };
}

/** Render pre-send check results: one row per check. */
function checkRows(checks: CheckResult[]): Array<Record<string, unknown>> {
  return checks.map((c) => ({
    check: c.id,
    name: c.name,
    result: c.ok ? 'pass' : c.skipped ? 'skip' : 'FAIL',
    detail: c.message,
  }));
}

/**
 * Humanized header for `book preview`: rebuilds the SDK preview shape with
 * dollar-formatted strings and a derived ticker. Used only in table mode;
 * JSON output preserves the raw SDK preview object.
 */
function humanizePreview(
  preview: {
    numContracts: bigint;
    maxContracts: bigint;
    minContracts: bigint;
    step: bigint;
    collateralToken: string;
    pricePerContract: bigint;
    totalCollateral: bigint;
    maxPayout: bigint;
    referrer: string;
    maker: string;
    expiry: bigint;
    isCall: boolean;
    strikes: bigint[];
  },
  order: OrderWithSignature,
  client: GetClientResult['client']
): Record<string, unknown> {
  const strikesUsd = preview.strikes.map((s) => Number(s) / 1e8);
  const type: 'PUT' | 'CALL' = preview.isCall ? 'CALL' : 'PUT';
  const expiry = Number(preview.expiry);
  const underlyingSym =
    underlyingSymbolByPriceFeed(order.rawApiData?.priceFeed, client.chainConfig.priceFeeds) ??
    'UNKNOWN';
  const collDec = collateralDecimalsFromOrder(order, client);
  const collSym =
    tokenSymbolByAddress(preview.collateralToken, client.chainConfig.tokens) ?? 'UNKNOWN';
  // Contract quantities use collateral decimals (USDC = 6); only strikes and
  // prices use the protocol's fixed 8-decimal scale.
  const numContractsHuman = Number(preview.numContracts) / 10 ** collDec;
  const maxContractsHuman = Number(preview.maxContracts) / 10 ** collDec;
  const minContractsHuman = Number(preview.minContracts) / 10 ** collDec;
  const pricePerContractHuman =
    Number(preview.pricePerContract) / 10 ** ORDER_PRICE_DECIMALS;
  const totalCollateralHuman = Number(preview.totalCollateral) / 10 ** collDec;

  // Multi-leg orders must not read as a vanilla `-C`/`-P` (bookMatch.structureInfo).
  const structureName =
    client.chainConfig.optionImplementations[order.rawApiData.implementation.toLowerCase()]?.name;
  // The app's breakeven (revamp.js rows(): strike ± premium per contract on
  // strikes[0]). A RANGER has none on the page, so none here.
  const breakeven =
    order.product === 'RANGER' || strikesUsd.length === 0
      ? undefined
      : preview.isCall
        ? strikesUsd[0]! + pricePerContractHuman
        : strikesUsd[0]! - pricePerContractHuman;
  return {
    ticker: formatStructureTicker(underlyingSym, expiry, strikesUsd, type, structureName),
    label: pageLabel(order),
    maker: preview.maker,
    referrer: preview.referrer,
    collateralToken: preview.collateralToken,
    collateralSymbol: collSym,
    product: order.product,
    numContracts: numContractsHuman.toString(),
    minContracts: minContractsHuman.toString(),
    maxContracts: maxContractsHuman.toString(),
    strikes: formatStrikeUsd(strikesUsd),
    pricePerContract: formatUsd(pricePerContractHuman, 4),
    // Table labels: what you pay, and the most you can be paid at expiry.
    // (JSON keeps upstream's `totalCollateral` name for the premium.)
    premium: formatUsd(totalCollateralHuman, 6),
    minCost: costRange(order).minCost ?? 'too small',
    maxCost: costRange(order).maxCost ?? 'too small',
    maxPayout: formatUsd(Number(preview.maxPayout) / 10 ** collDec, 6),
    ...(breakeven !== undefined ? { breakeven: formatUsd(breakeven, 4) } : {}),
    expiry: formatExpiry(expiry),
  };
}

// ---------------------------------------------------------------------------
// Selector helper — Fix 3: pick an order by (underlying, type, strike(s),
// expiry) instead of a volatile index. The legacy --order-index path still
// works as an escape hatch (with a stderr deprecation hint).
// ---------------------------------------------------------------------------

interface SelectorFlags {
  orderIndex?: string;
  underlying?: string;
  type?: string;
  strike?: string;
  strikes?: string;
  expiry?: string;
  strict?: boolean;
}

/**
 * Resolve an order from either --order-index OR the
 * (--underlying/--type/--strike(s)/--expiry) selector group. Exactly one path
 * must be specified.
 *
 * Exit codes:
 *   - 2 when no selector args at all (or both paths supplied)
 *   - 4 when zero live orders match the selector
 *
 * For multi-match, picks the cheapest pricePerContract (book fills always
 * BUY per CLAUDE.md). `--strict` turns multi-match into a hard error instead.
 */
function resolveOrderBySelector(
  orders: OrderWithSignature[],
  client: GetClientResult['client'],
  flags: SelectorFlags
): OrderWithSignature {
  const hasIndex = flags.orderIndex !== undefined && flags.orderIndex !== '';
  const hasSelectorBits =
    (flags.underlying !== undefined && flags.underlying !== '') ||
    (flags.type !== undefined && flags.type !== '') ||
    (flags.strike !== undefined && flags.strike !== '') ||
    (flags.strikes !== undefined && flags.strikes !== '') ||
    (flags.expiry !== undefined && flags.expiry !== '');

  if (!hasIndex && !hasSelectorBits) {
    const err = new Error(
      'Pick an order: pass either --order-index <n>, or the selector group ' +
        '(--underlying <asset> --type <PUT|CALL|RANGER|CALL_SPREAD|PUT_SPREAD> --strike <usd> --expiry <unix-seconds>). ' +
        'The selector group is preferred — --order-index is volatile across calls.'
    );
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }
  if (hasIndex && hasSelectorBits) {
    const err = new Error(
      '--order-index is mutually exclusive with --underlying/--type/--strike(s)/--expiry. Pick one path.'
    );
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }

  if (hasIndex) {
    process.stderr.write(
      'Note: --order-index is volatile across calls. Prefer --underlying/--type/--strike/--expiry for stable selection.\n'
    );
    return resolveOrderByIndex(orders, flags.orderIndex);
  }

  // Selector path — validate.
  const missing: string[] = [];
  if (!flags.underlying) missing.push('--underlying');
  if (!flags.type) missing.push('--type');
  if (!flags.strike && !flags.strikes) missing.push('--strike (or --strikes)');
  if (!flags.expiry) missing.push('--expiry');
  if (missing.length > 0) {
    const err = new Error(
      `Selector path is incomplete — missing: ${missing.join(', ')}. ` +
        'Pass all of --underlying, --type, --strike (or --strikes), --expiry.'
    );
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }

  const underlying = flags.underlying!.toUpperCase();
  const typeInput = flags.type!.toUpperCase();
  // The product decides the match, not the call flag alone: RANGER and
  // CALL_SPREAD orders carry isCall=true too. The strike count follows the
  // product: 1 for PUT and CALL, 2 for a spread (strike, cap), 4 for RANGER.
  const typeFlag = TYPE_FLAG[typeInput];
  if (!typeFlag) {
    const err = new Error(`Invalid --type "${flags.type}". Expected ${TYPE_HELP}.`);
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }
  const product = typeFlag.product;
  const type: 'PUT' | 'CALL' = product === 'PUT' || product === 'PUT_SPREAD' ? 'PUT' : 'CALL';
  const wantStrikesUsd: number[] = flags.strikes
    ? flags.strikes.split(',').map((s) => strictNumber(s))
    : [strictNumber(flags.strike)];
  if (wantStrikesUsd.length !== typeFlag.strikes) {
    const examples: Record<number, string> = {
      1: '--strike 2200',
      2: '--strikes 2220,2240 (strike, then the cap)',
      4: '--strikes 78500,79000,80000,80500',
    };
    const hint =
      typeFlag.strikes === 1 && wantStrikesUsd.length === 2
        ? ` For a spread pass --type ${type}_SPREAD.`
        : '';
    const err = new Error(
      `--type ${typeInput} needs ${typeFlag.strikes} strike${typeFlag.strikes === 1 ? '' : 's'}, e.g. ${examples[typeFlag.strikes]}.${hint}`
    );
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }
  if (wantStrikesUsd.some((n) => Number.isNaN(n) || n <= 0)) {
    const err = new Error(
      `Invalid strikes: ${flags.strikes ?? flags.strike}. Expected positive USD numbers.`
    );
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }
  const wantStrikesRaw = wantStrikesUsd.map((s) => BigInt(Math.round(s * 1e8)));
  const wantExpiry = strictInt(flags.expiry);
  if (Number.isNaN(wantExpiry) || wantExpiry <= 0) {
    const err = new Error(`Invalid --expiry "${flags.expiry}". Expected unix seconds.`);
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }

  // Resolve underlying -> price feed for matching.
  const feedResult = resolvePriceFeed(underlying, client.chainConfig.priceFeeds);
  if ('error' in feedResult) {
    const err = new Error(feedResult.error.replace('underlying', '--underlying'));
    (err as { exitCode?: number }).exitCode = 2;
    throw err;
  }
  const wantPriceFeed = feedResult.feed;

  // Shared predicate — `book check` uses the same one, so the two commands
  // cannot disagree about what the book holds.
  const matches = findMatchingOrders(orders, {
    priceFeed: wantPriceFeed,
    type,
    strikesRaw: wantStrikesRaw,
    expiry: wantExpiry,
    product,
  });

  if (matches.length === 0) {
    const strikeLabel = wantStrikesUsd.join('/');
    const err = new Error(
      `No live order matches underlying=${underlying} type=${typeInput} strike=${strikeLabel} expiry=${wantExpiry}. ` +
        `Run 'odette orders --underlying ${underlying} --type ${typeInput}' to see what's listed.`
    );
    (err as { exitCode?: number }).exitCode = 4;
    throw err;
  }

  if (matches.length === 1) {
    return matches[0]!;
  }

  // Two implementations can share a strike count, type and expiry (e.g.
  // CALL_CONDOR vs IRON_CONDOR, both 4 strikes). Their payoffs differ, so
  // silently picking the cheaper one would hand the caller a different product
  // than they priced. Make them disambiguate.
  const matchedStructures = new Set(
    matches.map(
      (o) =>
        client.chainConfig.optionImplementations[
          o.rawApiData?.implementation?.toLowerCase() ?? ''
        ]?.name ?? 'UNKNOWN'
    )
  );
  if (matchedStructures.size > 1) {
    const err = new Error(
      `Selector matches more than one structure: ${[...matchedStructures].sort().join(', ')}. ` +
        'These have different payoffs — pass --order-index to pick one explicitly.'
    );
    (err as { exitCode?: number }).exitCode = 4;
    throw err;
  }

  // Multi-match. --strict: hard error. Default: cheapest BUY (lowest price).
  if (flags.strict) {
    const err = new Error(
      `${matches.length} live orders match the selector. Pass --order-index to disambiguate, or drop --strict.`
    );
    (err as { exitCode?: number }).exitCode = 4;
    throw err;
  }
  const chosen = matches.reduce((best, curr) =>
    curr.order.price < best.order.price ? curr : best
  );
  process.stderr.write(
    `Selected order from maker ${chosen.order.maker} (cheapest of ${matches.length} matching).\n`
  );
  return chosen;
}

// ---------------------------------------------------------------------------
// register()
// ---------------------------------------------------------------------------

export function register(program: Command): void {
  // Top level: `odette orders`, `odette fill`, ... (upstream: `thetanuts book ...`).
  const grp = program;

  registerReads(grp);
  registerCheck(grp);
  registerWrites(grp);
}

// ---------------------------------------------------------------------------
// Pre-trade liquidity check
// ---------------------------------------------------------------------------

function registerCheck(grp: Command): void {
  grp
    .command('check')
    .description(
      'Pre-trade liquidity check: scan the Odette book for a matching strike/expiry/type ' +
        '(including strikes that sit on a structure leg)'
    )
    .requiredOption('--underlying <asset>', 'underlying asset (e.g. ETH, BTC, SOL, BNB)')
    .requiredOption('--type <type>', 'option type (PUT|CALL)')
    .requiredOption('--strike <price>', 'target strike price in USD')
    .requiredOption('--expiry <ts>', 'expiry unix timestamp')
    .requiredOption('--direction <dir>', 'buy (the only side: the CLI buys options, it never sells or closes)')
    .option('--size <contracts>', 'desired contract size (if omitted, shows all available)')
    .action(async (_local: unknown, cmd: Command) => {
      const opts = getGlobalOpts(cmd);
      const local = cmd.opts<{
        underlying: string;
        type: string;
        strike: string;
        expiry: string;
        direction: string;
        size?: string;
      }>();

      const underlying = local.underlying.toUpperCase();
      const type = local.type.toUpperCase();
      const direction = local.direction.toLowerCase();
      const strike = strictNumber(local.strike);
      const expiry = strictInt(local.expiry);
      const size = local.size !== undefined ? strictNumber(local.size) : undefined;

      // Underlying is validated against chain config after the client exists —
      // the old hardcoded ETH|BTC gate made every SOL/DOGE/XRP/BNB/AVAX order
      // on the book unreachable from this command.
      const missing: string[] = [];
      if (!['PUT', 'CALL'].includes(type)) missing.push('--type (PUT|CALL)');
      if (!strike || Number.isNaN(strike)) missing.push('--strike (price)');
      if (!expiry || Number.isNaN(expiry)) missing.push('--expiry (unix timestamp)');
      if (direction !== 'buy') missing.push('--direction (buy — Odette buys options only)');
      if (size !== undefined && Number.isNaN(size)) missing.push('--size (number)');

      if (missing.length > 0) {
        renderError(
          new Error(`Missing or invalid required parameters: ${missing.join(', ')}`),
          renderOpts(opts)
        );
        process.exit(2);
      }

      const params: CheckParams = {
        underlying,
        type: type as 'PUT' | 'CALL',
        strike,
        expiry,
        direction: direction as 'buy' | 'sell',
        ...(size !== undefined ? { size } : {}),
      };

      try {
        const { client, referrer } = getClient(opts);

        const feedResult = resolvePriceFeed(underlying, client.chainConfig.priceFeeds);
        if ('error' in feedResult) {
          renderError(new Error(feedResult.error), renderOpts(opts));
          process.exit(1);
          return;
        }

        // Buy side only: Odette orders are maker asks.
        const orders = eligibleOrders(
          await fetchOrdersOnce(client),
          client,
          params.direction
        );

        const core = computeCheckResult(orders, params, {
          priceFeed: feedResult.feed,
          implementations: client.chainConfig.optionImplementations,
          maxContracts: (o) => client.optionBook.calculateMaxContracts(o),
          contractScale: 10 ** (client.chainConfig.tokens.USDC?.decimals ?? 6),
          cliExecutable: params.direction === 'buy',
          referrer,
        });

        render(core, renderOpts(opts));
      } catch (err) {
        renderError(err, renderOpts(opts));
        process.exit((err as { exitCode?: number }).exitCode ?? 1);
      }
    });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function registerReads(grp: Command): void {
  grp
    .command('orders')
    .allowExcessArguments(false)
    .description('List Odette orders you can buy now (PUT, LINEAR_CALL, RANGER, CALL_SPREAD, PUT_SPREAD on USDC)')
    .option('--underlying <asset>', 'filter by underlying (e.g. ETH, BTC, SOL, BNB)')
    .argument('[product]', `list one product: SPREAD (both spreads), ${TYPE_HELP}`)
    .option('--type <type>', `filter by product: SPREAD (both spreads), ${TYPE_HELP}`)
    .option('--min-expiry <ts>', 'filter by minimum expiry timestamp (unix seconds)')
    .action(async (productArg: string | undefined, _local: unknown, cmd: Command) => {
      const opts = getGlobalOpts(cmd);
      const local = cmd.opts<{ underlying?: string; type?: string; minExpiry?: string }>();
      try {
        // Read the product before any network call, so a typo costs nothing.
        const productInput = productArg ?? local.type;
        if (productArg !== undefined && local.type !== undefined) {
          throw Object.assign(new Error(`Pass the product once: "${productArg}" or --type ${local.type}, not both.`), { exitCode: 2 });
        }
        let wantProducts: ReadonlySet<OrderWithSignature['product']> | null = null;
        if (productInput !== undefined) {
          wantProducts = listedProducts(productInput);
          if (wantProducts === null) {
            throw Object.assign(new Error(`Invalid product "${productInput}". Expected SPREAD, ${TYPE_HELP}.`), { exitCode: 2 });
          }
        }
        const { client } = getClient(opts);

        // Fetch the full book and filter client-side. The SDK's filterOrders()
        // currently throws on certain API response shapes (`response.orders`
        // undefined); fetching once and filtering here keeps the CLI working
        // and preserves the per-invocation cache for downstream commands.
        const allOrders = await fetchOrdersOnce(client);
        // Canonical CLI book: cash-settled USDC asks only. Assign indices
        // before applying display filters so `--underlying` / `--type` never
        // renumber a row relative to `book preview/fill --order-index`.
        const indexedEligible = eligibleOrders(allOrders, client, 'buy').map(
          (order, index) => ({ order, index })
        );

        const minExpiry = local.minExpiry
          ? strictInt(local.minExpiry)
          : null;
        if (minExpiry !== null && Number.isNaN(minExpiry)) {
          const err = new Error(`Invalid --min-expiry "${local.minExpiry}". Expected unix seconds.`);
          (err as { exitCode?: number }).exitCode = 2;
          throw err;
        }

        // Resolve underlying symbol -> price-feed address via chain config so
        // we can match the order's priceFeed instead of relying on the API
        // server-side filter.
        let wantPriceFeed: string | null = null;
        if (local.underlying) {
          const feed = client.chainConfig.priceFeeds[local.underlying.toUpperCase()];
          if (!feed) {
            const known = Object.keys(client.chainConfig.priceFeeds).join(', ');
            throw new Error(
              `Unknown --underlying "${local.underlying}". Known: ${known}.`
            );
          }
          wantPriceFeed = feed.toLowerCase();
        }

        const filtered = indexedEligible.filter(({ order: o }) => {
          // A RANGER or a CALL_SPREAD carries isCall=true on chain but is not a call,
          // so filter by product.
          if (wantProducts !== null && !wantProducts.has(o.product)) return false;
          if (wantPriceFeed !== null) {
            const pf = o.rawApiData?.priceFeed?.toLowerCase();
            if (pf !== wantPriceFeed) return false;
          }
          if (minExpiry !== null) {
            if (Number(o.order.expiry) < minExpiry) return false;
          }
          return true;
        });

        // Table mode gets humanized columns (ticker, $-formatted strike/
        // premium/available, ISO expiry). JSON/CSV/YAML stay byte-stable with
        // the raw on-chain decimals scripts depend on.
        const ro = renderOpts(opts);
        const isTable = (ro.output ?? 'table') === 'table';
        const rows = isTable
          ? filtered.map(({ order, index }) => summarizeOrderHuman(order, client, index))
          : filtered.map(({ order, index }) => summarizeOrder(order, index));
        render(rows, ro);
      } catch (err) {
        renderError(err, renderOpts(opts));
        process.exit((err as { exitCode?: number }).exitCode ?? 1);
      }
    });

  grp
    .command('preview')
    .description('Preview a fill against an order without sending a transaction')
    .option('--order-index <n>', 'index into the live orders array (legacy — prefer the selector flags below)')
    .option('--underlying <asset>', 'underlying asset, e.g. ETH, BTC, SOL, BNB (use with --type/--strike/--expiry instead of --order-index)')
    .option('--type <type>', `${TYPE_HELP} (use with --underlying/--strike(s)/--expiry)`)
    .option('--strike <usd>', 'single strike in USD (PUT or CALL)')
    .option('--strikes <csv>', 'comma-separated strikes in USD (spread: strike,cap; RANGER: 4 values)')
    .option('--expiry <ts>', 'unix expiry seconds')
    .option('--strict', 'when multiple orders match the selector, error instead of picking the cheapest')
    .option('--collateral <n>', `${COLLATERAL_HELP} Omit to preview a max fill.`)
    .action(async (_local: unknown, cmd: Command) => {
      const opts = getGlobalOpts(cmd);
      const local = cmd.opts<{
        orderIndex?: string;
        underlying?: string;
        type?: string;
        strike?: string;
        strikes?: string;
        expiry?: string;
        strict?: boolean;
        collateral?: string;
      }>();
      try {
        const res = getClient(opts);
        const { client } = res;
        const orders = eligibleOrders(await fetchOrdersOnce(client), client, 'buy');
        const order = resolveOrderBySelector(orders, client, local);
        const collateralAmount = computeCollateralAmount(order, client, local);
        const preview = previewBookFill(client, order, collateralAmount);

        // Read-only pre-send checks. Without a signer the taker checks (11-13)
        // cannot run; the chain-side checks (1-10) still do.
        const checks = await client.optionBook.checkFill(order, collateralAmount, {
          simulate: res.hasSigner,
        });
        const ro = renderOpts(opts);
        const isTable = (ro.output ?? 'table') === 'table';
        if (isTable) {
          render(humanizePreview(preview, order, client), ro);
          process.stdout.write('\nChecks:\n');
          render(checkRows(checks), ro);
        } else {
          render({ ...preview, ...previewFacts(order), checks }, ro);
        }
      } catch (err) {
        renderError(err, renderOpts(opts));
        const exit = (err as { exitCode?: number }).exitCode ?? 1;
        process.exit(exit);
      }
    });

  grp
    .command('max-contracts')
    .description('Compute the maximum fillable contracts for an order')
    .option('--order-index <n>', 'index into the live orders array (legacy)')
    .option('--underlying <asset>', 'underlying asset, e.g. ETH, BTC, SOL, BNB')
    .option('--type <type>', TYPE_HELP)
    .option('--strike <usd>', 'single strike in USD (PUT or CALL)')
    .option('--strikes <csv>', 'comma-separated strikes in USD (spread: strike,cap; RANGER: 4 values)')
    .option('--expiry <ts>', 'unix expiry seconds')
    .option('--strict', 'when multiple orders match, error instead of picking the cheapest')
    .action(async (_local: unknown, cmd: Command) => {
      const opts = getGlobalOpts(cmd);
      const local = cmd.opts<{
        orderIndex?: string;
        underlying?: string;
        type?: string;
        strike?: string;
        strikes?: string;
        expiry?: string;
        strict?: boolean;
      }>();
      try {
        const { client } = getClient(opts);
        const orders = eligibleOrders(await fetchOrdersOnce(client), client, 'buy');
        const order = resolveOrderBySelector(orders, client, local);
        const maxContracts = client.optionBook.calculateMaxContracts(order);
        render({ maxContracts: maxContracts.toString() }, renderOpts(opts));
      } catch (err) {
        renderError(err, renderOpts(opts));
        const exit = (err as { exitCode?: number }).exitCode ?? 1;
        process.exit(exit);
      }
    });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

function registerWrites(grp: Command): void {
  grp
    .command('fill')
    .description('Fill an order (preview → allowance check → confirm → send)')
    .option('--order-index <n>', 'index into the live orders array (legacy — prefer the selector flags below)')
    .option('--underlying <asset>', 'underlying asset, e.g. ETH, BTC, SOL, BNB (use with --type/--strike/--expiry instead of --order-index)')
    .option('--type <type>', TYPE_HELP)
    .option('--strike <usd>', 'single strike in USD (PUT or CALL)')
    .option('--strikes <csv>', 'comma-separated strikes in USD (spread: strike,cap; RANGER: 4 values)')
    .option('--expiry <ts>', 'unix expiry seconds')
    .option('--strict', 'when multiple orders match the selector, error instead of picking the cheapest')
    .option('--collateral <n>', `${COLLATERAL_HELP} Omit to fill the maximum available.`)
    .option(
      '--approve-amount <max|n>',
      'approval amount when allowance is insufficient: "exact", "max" (unlimited, MaxUint256), or a decimal USDC amount. Default: this fill\'s premium (never above --collateral) plus 0.01 USDC.'
    )
    .action(async (_local: unknown, cmd: Command) => {
      const opts = getGlobalOpts(cmd);
      const local = cmd.opts<{
        orderIndex?: string;
        underlying?: string;
        type?: string;
        strike?: string;
        strikes?: string;
        expiry?: string;
        strict?: boolean;
        collateral?: string;
        approveAmount?: string;
      }>();
      try {
        // Without --collateral, fill buys the order's maximum size. Never do
        // that unattended: --yes must come with an explicit budget.
        if (opts.yes && !opts.dryRun && (local.collateral === undefined || local.collateral.trim() === '')) {
          const err = new Error(
            '--yes needs --collateral <usdc>. Without it, fill buys the maximum size of the order. ' +
              'Pass the USDC you want to spend, or drop --yes to confirm the size yourself.'
          );
          (err as Error & { exitCode?: number }).exitCode = 2;
          throw err;
        }
        if (!opts.dryRun && local.orderIndex !== undefined && local.orderIndex !== '') {
          const err = new Error(
            'Live book fills require the stable selector flags ' +
              '(--underlying, --type, --strike/--strikes, --expiry). ' +
              '--order-index is volatile and is allowed only with --dry-run.'
          );
          (err as Error & { exitCode?: number }).exitCode = 2;
          throw err;
        }

        const res = getClient(opts);
        requireSigner(res);
        const { client } = res;

        const orders = eligibleOrders(await fetchOrdersOnce(client), client, 'buy');
        const order = resolveOrderBySelector(orders, client, local);
        assertEligibleOrder(order, client, 'buy');
        const collateralAmount = computeCollateralAmount(order, client, local);

        // 1+2+3: build preview, render it.
        const preview = previewBookFill(client, order, collateralAmount);
        const ro = renderOpts(opts);
        const isTable = (ro.output ?? 'table') === 'table';
        const previewWithPayout: Record<string, unknown> = isTable
          ? humanizePreview(preview, order, client)
          : { ...preview, ...previewFacts(order) };
        // In table mode the preview is its own block. For machine output we
        // hold it back and fold it into the single dry-run object below —
        // emitting two top-level JSON documents on stdout made `book fill
        // --dry-run -o json` unparseable by `jq`/`JSON.parse`.
        const deferPreview = !isTable && opts.dryRun;
        if (!deferPreview) render(previewWithPayout, ro);

        const collateralAddr = preview.collateralToken;
        const spender = preview.optionBook;
        // Approve the ceiling, not the floored display premium: one unit of
        // slack costs 1e-6 USDC and survives either contract rounding rule.
        const required = bookPremiumCeiling(preview);

        // A re-quote before send sizes the budget again. The SDK refuses a fill
        // above budget + BUDGET_TOLERANCE_USDC, so that bounds any fresh premium.
        // When the fill is capped at the order's maximum, the premium is far below
        // the budget: approve this fill plus the same margin, not the whole budget.
        // A re-quote that needs more asks for a top-up below.
        const budgetCover =
          collateralAmount === undefined
            ? required
            : (collateralAmount < required ? collateralAmount : required) + BUDGET_TOLERANCE_USDC;
        const defaultCover = budgetCover > required ? budgetCover : required;

        // Resolve how much to approve, IF approval ends up being needed.
        //   undefined → this fill's premium (never above the --collateral
        //               budget) plus 0.01 USDC, so a re-quote before send
        //               rarely needs a second approval
        //   "exact"   → the exact premium
        //   "max"     → MaxUint256
        //   numeric   → toBigInt(value, decimals); below the premium is refused
        const collateralDecimals = collateralDecimalsFromOrder(order, client);
        let approveAmount: bigint;
        let approveIsMax = false;
        if (local.approveAmount === undefined) {
          approveAmount = defaultCover;
        } else if (local.approveAmount === 'exact') {
          approveAmount = required;
        } else if (local.approveAmount === 'max') {
          approveAmount = MaxUint256;
          approveIsMax = true;
        } else {
          let parsed: bigint;
          try {
            parsed = client.utils.toBigInt(local.approveAmount, collateralDecimals);
          } catch {
            const err = new Error(`Invalid --approve-amount "${local.approveAmount}". Use exact, max, or a USDC amount.`);
            (err as Error & { exitCode?: number }).exitCode = 2;
            throw err;
          }
          if (parsed < required) {
            const err = new Error(
              `--approve-amount ${local.approveAmount} USDC is below this fill's premium ` +
                `(${client.utils.fromBigInt(required, collateralDecimals)} USDC). The fill would fail after the approval.`
            );
            (err as Error & { exitCode?: number }).exitCode = 2;
            throw err;
          }
          approveAmount = parsed;
        }
        // The allowance this fill asks for. An explicit --approve-amount is the
        // user's call; the default covers a re-quote.
        const allowanceNeeded = local.approveAmount === undefined ? defaultCover : required;

        // Dry-run: always emit the fill calldata regardless of allowance, plus
        // the would-be approve calldata if approval is needed. The user can
        // then submit both via a separate signer. We never prompt or broadcast.
        if (opts.dryRun) {
          const signerAddrDryRun = await client.signer!.getAddress();
          const currentAllowanceDryRun = await client.erc20.getAllowance(
            collateralAddr,
            signerAddrDryRun,
            spender
          );
          const fillEncoded = client.optionBook.encodeFillOrder(order, collateralAmount);
          let approveEncoded: ReturnType<typeof client.erc20.encodeApprove> | null = null;
          if (currentAllowanceDryRun < allowanceNeeded) {
            approveEncoded = client.erc20.encodeApprove(
              collateralAddr,
              spender,
              approveAmount
            );
          }
          // In table mode the raw fill calldata (often 4 KB+) crushes the
          // terminal; flag the renderer to truncate hex blobs. JSON/CSV/YAML
          // output is untouched so machine consumers still receive the full
          // payload. For the table path we substitute an explicit marker on
          // null-approve so the user doesn't see a confusing empty cell;
          // JSON consumers still get `approve: null` via the json branch.
          const ro = renderOpts(opts);
          const isTable = (ro.output ?? 'table') === 'table';
          const approveCell = isTable && approveEncoded === null
            ? '(none — allowance sufficient)'
            : approveEncoded;
          // Pre-send checks. Simulate only when the allowance already covers
          // the fill; otherwise the simulation would revert on approval alone.
          const checksDryRun = await client.optionBook.checkFill(order, collateralAmount, {
            simulate: currentAllowanceDryRun >= required,
          });
          render(
            {
              dryRun: true,
              referrer: ODETTE_REFERRER,
              ...(deferPreview ? { preview: previewWithPayout } : {}),
              approve: approveCell,
              fill: fillEncoded,
              ...(isTable ? {} : { checks: checksDryRun }),
            },
            { ...ro, truncate: true }
          );
          if (isTable) {
            process.stdout.write('\nChecks:\n');
            render(checkRows(checksDryRun), ro);
          }
          process.exit(0);
        }

        // Live path: run the pre-send checks before any prompt. A missing
        // approval (check 12) is fixed by the approve step below; any other
        // failure stops here.
        const preChecks = await client.optionBook.checkFill(order, collateralAmount, { simulate: false });
        const blocking = preChecks.filter((c) => !c.ok && c.id !== 12);
        if (blocking.length > 0) {
          render(checkRows(preChecks), ro);
          const err = new Error(blocking.map((c) => c.message).join(' '));
          (err as Error & { exitCode?: number }).exitCode = 1;
          throw err;
        }

        // Allowance check on the collateral token.
        const signerAddr = await client.signer!.getAddress();
        const currentAllowance = await client.erc20.getAllowance(
          collateralAddr,
          signerAddr,
          spender
        );
        if (currentAllowance < allowanceNeeded) {
          process.stderr.write(
            `Allowance is ${currentAllowance.toString()}, need ${allowanceNeeded.toString()}. ` +
              `Approving the OptionBook contract is required to proceed.\n`
          );
          if (approveIsMax) {
            process.stderr.write('WARNING: approving MaxUint256. The spender will be able to move any amount.\n');
          }
          const approvePromptAmount = approveIsMax
            ? 'unlimited (MaxUint256)'
            : approveAmount.toString();
          const approveOk = await confirm(
            `Approve ${approvePromptAmount} ${collateralAddr} to ${spender}?`,
            { yes: opts.yes, dryRun: opts.dryRun }
          );
          if (!approveOk) {
            process.stderr.write('Approval declined; aborting fill.\n');
            process.exit(3);
          }
          await client.erc20.ensureAllowance(collateralAddr, spender, approveAmount);
        }

        // Final confirm for the fill itself (separate prompt — never bundled).
        const ok = await confirm('Proceed with fill?', {
          yes: opts.yes,
          dryRun: opts.dryRun,
        });
        if (!ok) process.exit(3);

        // Refetch the live book RIGHT before broadcast to close the staleness
        // window: the user may have paused on a prompt. Odette re-signs every
        // order about once a minute with a new price, so match the same
        // instrument (not the same signature) and re-confirm changed terms.
        // This runs even under --yes; only --dry-run skips it above.
        const freshOrders = await fetchOrdersFresh(client);
        const freshOrder = findSameInstrument(freshOrders, order);
        if (!freshOrder) {
          process.stderr.write(
            'This instrument is no longer in the Odette book (filled, cancelled or expired). Aborting.\n'
          );
          process.exit(1);
        }
        assertEligibleOrder(freshOrder, client, 'buy');
        const freshPreview = previewBookFill(client, freshOrder, collateralAmount);
        if (
          freshPreview.numContracts !== preview.numContracts ||
          freshPreview.totalCollateral !== preview.totalCollateral
        ) {
          const usd = (v: bigint, d: number) => client.utils.fromBigInt(v, d);
          process.stderr.write(
            `Odette re-quoted this order: price ${usd(preview.pricePerContract, ORDER_PRICE_DECIMALS)} -> ` +
              `${usd(freshPreview.pricePerContract, ORDER_PRICE_DECIMALS)} USD per contract, ` +
              `contracts ${usd(preview.numContracts, collateralDecimals)} -> ${usd(freshPreview.numContracts, collateralDecimals)}, ` +
              `premium ${usd(preview.totalCollateral, collateralDecimals)} -> ${usd(freshPreview.totalCollateral, collateralDecimals)} USDC.\n`
          );
          const priceRose = freshPreview.pricePerContract > preview.pricePerContract;
          if (opts.yes && priceRose) {
            process.stderr.write('The price rose. --yes does not accept a worse price. Run `odette fill` again.\n');
            process.exit(3);
          }
          if (!opts.yes) {
            const again = await confirm('Proceed at the new terms?', { yes: false, dryRun: opts.dryRun });
            if (!again) process.exit(3);
          }
        }

        // The fresh quote can need more than was approved. Ask for the rest here,
        // before the send, unless the user named their own limit with
        // --approve-amount <n>: then the fill's check 12 refuses and says so.
        const freshRequired = bookPremiumCeiling(freshPreview);
        const namedLimit = local.approveAmount !== undefined && local.approveAmount !== 'exact' && local.approveAmount !== 'max';
        if (!namedLimit) {
          const allowanceNow = await client.erc20.getAllowance(collateralAddr, signerAddr, spender);
          if (allowanceNow < freshRequired) {
            process.stderr.write(
              `The re-quote needs ${freshRequired.toString()} of allowance; it is ${allowanceNow.toString()}. Another approval is required.\n`
            );
            const topUpOk = await confirm(`Approve ${freshRequired.toString()} ${collateralAddr} to ${spender}?`, {
              yes: opts.yes,
              dryRun: opts.dryRun,
            });
            if (!topUpOk) {
              process.stderr.write('Approval declined; aborting fill.\n');
              process.exit(3);
            }
            await client.erc20.ensureAllowance(collateralAddr, spender, freshRequired);
          }
        }

        // 7+8: send + render receipt — broadcast against the FRESH order.
        const receipt = await client.optionBook.fillOrder(freshOrder, collateralAmount, {
          onSent: (h) =>
            process.stderr.write(
              `Fill sent: ${h} (https://basescan.org/tx/${h}). Waiting for the receipt. Do not run fill again.\n`
            ),
        });
        // Best-effort spot fetch for USD-equivalent gas cost. Never blocks
        // success rendering — `fetchEthUsdSafe` swallows API failures.
        // The fill is mined: show its hash before any optional lookup, so it is
        // on screen even if the user interrupts. Never re-run a mined fill.
        process.stderr.write(`Fill mined: ${receipt.hash} (https://basescan.org/tx/${receipt.hash})\n`);
        const ethUsd = await fetchEthUsdSafe(client.api);
        const fillEvent = extractOrderFilledEvent(receipt, freshPreview.optionBook);
        // Print the referrer the CHAIN recorded, and say so when it is not Odette's.
        const recordedReferrer = fillEvent?.['referrer'];
        const referrerMatches =
          typeof recordedReferrer === 'string' &&
          recordedReferrer.toLowerCase() === ODETTE_REFERRER.toLowerCase();
        if (!referrerMatches) {
          process.stderr.write(
            `Referrer mismatch: the chain recorded ${String(recordedReferrer ?? 'no OrderFilled event')}; ` +
              `expected ${ODETTE_REFERRER}. This is a bug. Report it with the tx hash.\n`
          );
        }
        const optionAddress = fillEvent?.['optionAddress'];
        const usdcDecimals = client.chainConfig.tokens.USDC?.decimals ?? 6;
        const premiumAmountRaw = fillEvent?.['premiumAmountRaw'];
        const feeCollectedRaw = fillEvent?.['feeCollectedRaw'];
        const extra: Record<string, unknown> = {
          ticker: tickerForOrder(freshOrder, client),
          ...(fillEvent ?? {}),
          ...(typeof premiumAmountRaw === 'string'
            ? {
                premiumPaid: `${formatUsd(
                  Number(premiumAmountRaw) / 10 ** usdcDecimals,
                  6
                )} USDC`,
              }
            : {}),
          ...(typeof feeCollectedRaw === 'string'
            ? {
                protocolFee: `${formatUsd(
                  Number(feeCollectedRaw) / 10 ** usdcDecimals,
                  6
                )} USDC`,
              }
            : {}),
          referrerMatches,
          ...(typeof optionAddress === 'string'
            ? { optionExplorer: `https://basescan.org/address/${optionAddress}` }
            : {}),
          txExplorer: `https://basescan.org/tx/${receipt.hash}`,
        };
        render(buildTxReceiptPayload(receipt, ethUsd, extra), renderOpts(opts));
      } catch (err) {
        renderError(err, renderOpts(opts));
        const exit = (err as { exitCode?: number }).exitCode ?? 1;
        process.exit(exit);
      }
    });
}

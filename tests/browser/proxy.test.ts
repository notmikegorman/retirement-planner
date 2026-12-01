/**
 * THE QUOTE PROXY, END TO END IN THE BROWSER LANE (Phase 6): the REAL app in
 * local mode, the REAL proxy handler module mounted on a local port
 * (quoteProxyAdapter.ts — the same bytes wrangler deploys), a fixture Yahoo
 * upstream — and a real Refresh-prices click flowing through all of it. No
 * Cloudflare account, no network: the lane stays offline because the
 * handler's upstream base is an env parameter, which is exactly the seam the
 * unit tests use.
 *
 * The pointing mechanism under test is the REAL one, not an injection: the
 * page boots with the localStorage override (fplan-quote-proxy) set to the
 * adapter's origin — the same deploy-then-point flow the README documents,
 * exercised end to end.
 *
 * Failure legs, per the store's own rule (per-symbol failure is DATA):
 *  - a symbol the upstream rejects (Yahoo's 404 + chart.error shape) lands as
 *    that one symbol's error, never a thrown refresh;
 *  - a DOWN upstream (server gone) turns into the proxy's 502, which lands
 *    the same way — and the previously stored quote survives untouched, with
 *    its honest fetchedAt.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createServer, type Server } from 'node:http';
import type { QuoteRefreshResult, QuotesFile } from '../../src/shared/types';
import { syntheticIndexChart, weekdays } from '../fixtures/syntheticIndexHistory';
import { VTI_FIXTURE_TEXT, driveSeedFiles } from './driveFixtures';
import { mountQuoteProxy, type MountedProxy } from './quoteProxyAdapter';
import { serveStatic, type StaticServer } from './staticServer';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const distUi = path.join(repoRoot, 'dist', 'ui');

/**
 * Ten years of ^GSPC closes up to today, stepped around THIS MONTH'S START so
 * each month-end window's answer is a round number whatever the date the lane
 * runs: 12 months 6000 → 6600 (+10.0%), 3 years 5000 → (+32.0%), 5 years
 * 4000 → (+65.0%). Every close this month is 9999 — any of them reaching a
 * card would show at once (the Dashboard is month-end only, 2026-12-01).
 */
const MONTH_START = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
  .format(new Date())
  .slice(0, 7)
  .concat('-01');
const yearsBack = (ymd: string, n: number) => `${Number(ymd.slice(0, 4)) - n}${ymd.slice(4)}`;
const TODAY = new Date().toISOString().slice(0, 10);
const GSPC_HISTORY_TEXT = JSON.stringify(
  syntheticIndexChart({
    from: yearsBack(MONTH_START, 10),
    to: TODAY > MONTH_START ? TODAY : MONTH_START,
    close: (d) =>
      d < yearsBack(MONTH_START, 5)
        ? 4000
        : d < yearsBack(MONTH_START, 3)
          ? 5000
          : d < yearsBack(MONTH_START, 1)
            ? 6000
            : d < MONTH_START
              ? 6600
              : 9999,
  }),
);
/** The last weekday before this month — the close every window ends on. */
const LAST_CLOSE = weekdays(yearsBack(MONTH_START, 1), MONTH_START)
  .filter((d) => d < MONTH_START)
  .pop()!;

/** The seeded quote's fetchedAt — what a successful refresh must move. */
const SEEDED_FETCHED_AT = '2026-08-28T12:00:00.000Z';

type ApiWindow = Window & {
  __fplanApi: {
    getQuotes(): Promise<QuotesFile>;
    refreshQuotes(symbols?: string[]): Promise<QuoteRefreshResult>;
  };
};

describe('quote proxy e2e: local mode, real handler, fixture upstream', () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let staticServer: StaticServer;
  let upstream: Server;
  let proxy: MountedProxy;
  const pageErrors: string[] = [];
  /** Upstream requests for ^GSPC — the Dashboard's history, and only its. */
  let gspcHits = 0;
  /** The range each of those asked for. */
  const gspcRanges: string[] = [];

  beforeAll(async () => {
    await build({ configFile: path.join(repoRoot, 'vite.config.ts'), logLevel: 'warn' });
    browser = await chromium.launch();
    staticServer = await serveStatic(distUi, { spaFallback: true });

    // The Yahoo double: the captured VTI fixture, and Yahoo's own
    // unknown-symbol shape (HTTP 404 + chart.error) for anything else.
    upstream = createServer((req, res) => {
      if ((req.url ?? '').startsWith('/v8/finance/chart/%5EGSPC')) {
        gspcHits += 1;
        gspcRanges.push(new URL(req.url ?? '', 'http://x').searchParams.get('range') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' }).end(GSPC_HISTORY_TEXT);
        return;
      }
      if ((req.url ?? '').startsWith('/v8/finance/chart/VTI')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(VTI_FIXTURE_TEXT);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          chart: {
            result: null,
            error: { code: 'Not Found', description: 'No data found, symbol may be delisted' },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const addr = upstream.address();
    if (addr === null || typeof addr === 'string') throw new Error('no port');
    proxy = await mountQuoteProxy({ UPSTREAM_BASE: `http://127.0.0.1:${addr.port}` });

    context = await browser.newContext();
    // Offline discipline: the page may reach its own origin and the proxy —
    // nothing else. (The proxy reaches the fixture upstream from NODE, so no
    // browser route exists for it at all.)
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(`${staticServer.origin}/`) || url.startsWith(`${proxy.origin}/`)) {
        return route.continue();
      }
      pageErrors.push(`blocked off-origin request: ${url}`);
      return route.abort();
    });
    // The REAL pointing mechanism: the localStorage override, set the way the
    // README's deploy-then-point step sets it (before the app boots). The
    // storage choice rides along as a returning user's remembered answer, so
    // Phase 7's boot gate doesn't stop this leg at the first-visit chooser.
    await context.addInitScript((proxyUrl: string) => {
      localStorage.setItem('fplan-quote-proxy', proxyUrl);
      localStorage.setItem('fplan-storage', 'opfs');
      // Friend mode defaults ON; this lane is a real-data session.
      localStorage.setItem('fplan-friend-mode', 'off');
    }, proxy.origin);

    page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    // Seed OPFS from a same-origin blank page, then boot the app in local mode.
    await page.goto(`${staticServer.origin}/__seed.html`);
    await page.evaluate(async (files: Record<string, string>) => {
      const opfs = await navigator.storage.getDirectory();
      await opfs.removeEntry('fplan-data', { recursive: true }).catch(() => undefined);
      const root = await opfs.getDirectoryHandle('fplan-data', { create: true });
      for (const [rel, text] of Object.entries(files)) {
        const handle = await root.getFileHandle(rel, { create: true });
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
      }
    }, driveSeedFiles());
    // Plan, not the root: the root is the Dashboard, which takes a snapshot
    // on arrival — and a snapshot refreshes VTI through the proxy, which
    // would hand the Refresh-prices leg below its answer before its click.
    // The Dashboard gets its own leg further down.
    await page.goto(`${staticServer.origin}/workbench?backend=local`);
    await page.locator('.verdict').first().waitFor({ state: 'visible', timeout: 180_000 });
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    await staticServer?.close();
    await proxy?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it('a real Refresh-prices click flows through the proxy and stores the quote', async () => {
    // The Accounts module (2026-08-30): a sidebar item, with Refresh prices
    // in the module banner.
    await page.getByRole('button', { name: 'Accounts' }).click();
    await page.getByRole('button', { name: 'Refresh prices' }).click();

    // The stored quote moves: same fixture price, a fresh fetchedAt.
    const deadline = Date.now() + 60_000;
    let quotes: QuotesFile;
    for (;;) {
      quotes = await page.evaluate(() => (window as unknown as ApiWindow).__fplanApi.getQuotes());
      if (quotes.VTI?.fetchedAt !== SEEDED_FETCHED_AT) break;
      if (Date.now() > deadline) throw new Error('the refresh never rewrote quotes.json');
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(quotes.VTI?.price).toBeGreaterThan(0);
    expect(quotes.VTI?.currency).toBe('USD');
    expect(quotes.VTI?.source).toBe('yahoo');

    // It went THROUGH the proxy, carrying the page's origin (which the
    // allowlist echoed — otherwise the page could never have read the body).
    const hit = proxy.seen.find((s) => s.url.includes('symbol=VTI'));
    expect(hit).toBeDefined();
    expect(hit?.origin).toBe(staticServer.origin);

    // And nothing failed per-symbol: no warn line under the button.
    expect(await page.locator('.field-help.warn').count()).toBe(0);
    expect(await page.locator('.error-banner', { hasText: 'Refresh failed' }).count()).toBe(0);
  }, 120_000);

  it('a symbol the upstream rejects lands as that symbol’s data, not a thrown refresh', async () => {
    const result = await page.evaluate(() =>
      (window as unknown as ApiWindow).__fplanApi.refreshQuotes(['NOPE']),
    );
    expect(result.results).toHaveLength(1);
    const outcome = result.results[0];
    if (outcome.ok) throw new Error('expected the unknown symbol to fail');
    expect(outcome.error).toContain('HTTP 404');
    // Nothing was stored for it, and the batch still answered.
    expect(result.quotes.NOPE).toBeUndefined();
  }, 60_000);

  it('the proxy’s own 400 is readable FROM THE PAGE — the CORS echo covers refusals too', async () => {
    const answer = await page.evaluate(async (proxyOrigin: string) => {
      const res = await fetch(`${proxyOrigin}/?symbol=${encodeURIComponent('bad!')}`);
      return { status: res.status, body: (await res.json()) as { error: string } };
    }, proxy.origin);
    expect(answer.status).toBe(400);
    expect(answer.body.error).toContain('ticker symbol');
  }, 60_000);

  it('the Dashboard: the S&P 500 zoomed out, fetched once, skipped within the hour, refetched when stale — and the plan re-scored', async () => {
    // The sidebar: Dashboard first, behind its separator, and no ticker.
    const trail = await page
      .locator('.sideNavItems > *')
      .evaluateAll((els) => els.map((e) => `${e.className}|${(e.textContent ?? '').trim()}`));
    expect(trail[0]).toContain('Dashboard');
    expect(trail[1]).toMatch(/^sideNavSep\|/);
    expect(trail.some((t) => t.includes('S&P 500'))).toBe(false);
    expect(gspcHits).toBe(0);

    await page.locator('.sideNav').getByRole('button', { name: 'Dashboard', exact: true }).click();
    const market = page.getByRole('region', { name: 'The market, last 12 months' });
    await expect.poll(() => market.innerText(), { timeout: 60_000 }).toContain('Up 10.0%');
    const text = await market.innerText();
    const fmt = (ymd: string) =>
      new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      });
    expect(text).toContain(`→ ${fmt(LAST_CLOSE)}`);
    expect(text).toContain('Updated monthly');
    expect(text).not.toContain('9999');
    expect(await page.getByRole('region', { name: 'The market, last 3 years' }).innerText()).toContain(
      '+32.0%',
    );
    expect(await page.getByRole('region', { name: 'The market, last 5 years' }).innerText()).toContain(
      '+65.0%',
    );
    expect(gspcRanges).toEqual(['10y']);

    // An activation within the hour does NOT refetch...
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(1_000);
    expect(gspcHits).toBe(1);

    // ...but a stale value does, whatever the real clock says (years old is
    // past the hour mid-session and before the settled close after it).
    await page.evaluate(() => {
      const key = 'fplan-sp500-history';
      const stale = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
      stale.fetchedAt = '2020-01-06T15:00:00.000Z';
      localStorage.setItem(key, JSON.stringify(stale));
      window.dispatchEvent(new Event('focus'));
    });
    await expect.poll(() => gspcHits, { timeout: 30_000 }).toBe(2);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              JSON.parse(localStorage.getItem('fplan-sp500-history') ?? '{}') as {
                fetchedAt?: string;
              }
            ).fetchedAt ?? '',
        ),
      )
      .not.toMatch(/^2020-/);

    // The plan half: arriving took today's snapshot (the seed holds none
    // from today), and the score card prints the Plan page's own final run.
    const plan = page.getByRole('region', { name: 'The retirement plan' });
    await expect
      .poll(() => plan.innerText(), { timeout: 300_000 })
      .toContain('chance the money lasts');
    // The very number the Plan page prints for its final run: the same
    // request, asked of the cache the Dashboard's run filled.
    const planPct = await page.evaluate(async () => {
      const w = window as unknown as {
        __fplanApi: {
          getPlan(): Promise<Record<string, unknown>>;
          getProfile(): Promise<{ settings: { mcPathsFinal: number; seed: number } }>;
          lookupCachedRun(req: unknown): Promise<{ result: { success: number } | null }>;
        };
      };
      const [plan, profile] = await Promise.all([w.__fplanApi.getPlan(), w.__fplanApi.getProfile()]);
      const { solver: _s, ...scenario } = plan;
      const { result } = await w.__fplanApi.lookupCachedRun({
        scenario,
        mode: 'montecarlo',
        paths: profile.settings.mcPathsFinal,
        seed: profile.settings.seed,
      });
      return result === null ? null : `${(result.success * 100).toFixed(1)}%`;
    });
    expect(planPct).not.toBeNull();
    expect(await plan.innerText()).toContain(planPct!);
    // And the monthly spend lands once the snapshot's solve does.
    await expect
      .poll(() => page.getByRole('region', { name: 'What the plan supports' }).innerText(), {
        timeout: 300_000,
      })
      .toMatch(/\$[\d,]+ \/ mo/);
    const rows = await page.evaluate(() =>
      (
        window as unknown as { __fplanApi: { getNetWorth(): Promise<Array<{ takenAt: string }>> } }
      ).__fplanApi.getNetWorth(),
    );
    const today = new Date().toDateString();
    expect(rows.filter((r) => new Date(r.takenAt).toDateString() === today)).toHaveLength(1);
  }, 420_000);

  it('a DOWN upstream fails per-symbol and the stored quote survives untouched', async () => {
    const before = await page.evaluate(() =>
      (window as unknown as ApiWindow).__fplanApi.getQuotes(),
    );
    await new Promise<void>((resolve) => upstream.close(() => resolve()));

    const result = await page.evaluate(() =>
      (window as unknown as ApiWindow).__fplanApi.refreshQuotes(['VTI']),
    );
    const outcome = result.results[0];
    if (outcome.ok) throw new Error('expected the down-upstream refresh to fail');
    expect(outcome.error).toContain('HTTP 502');

    // The failed symbol's PREVIOUS stored quote is intact — a stale price
    // with an honest asOf beats no price (the store's own rule).
    const after = await page.evaluate(() =>
      (window as unknown as ApiWindow).__fplanApi.getQuotes(),
    );
    expect(after.VTI).toEqual(before.VTI);
  }, 60_000);

  it('threw no page error', () => {
    expect(pageErrors).toEqual([]);
  });
});

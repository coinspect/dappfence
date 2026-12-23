/*
 * End-to-end telemetry pipeline.
 *
 * telemetry.html uses telemetry-manifest.json (PROTECTED mode) which declares
 *   telemetry: { eventsEndpoint: '/capture/events', logsEndpoint: '/capture/logs' }
 * and also carries data-events-endpoint="/capture/events-config" on the dappfence
 * script tag (via templateFlags). Both are set so the SW must prefer the
 * manifest-sourced URL — manifest > config fallback.
 *
 * Tampering a subresource triggers a FILE_UNTRUSTED verdict → batched → POSTed
 * to /capture/events. Tampering the manifest triggers MANIFEST_UNTRUSTED on
 * manifest re-fetch (the cached manifest still supplies the endpoint). The
 * dev server's /capture/* sink records POST bodies; the test polls
 * /api/test-responses to observe what landed.
 *
 * The 500-survival test is intentionally observational — it measures how long
 * the SW stays alive under persistent send failures, both with foreground
 * activity and with the tab navigated away. No tight assertions on duration.
 */
import { expect, test } from '../sw-fixtures';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import type { SWHelper, ServiceWorkerWithClose } from '../sw-fixtures';

type SwConsoleLine = { type: string; text: string; swUrl: string };

// Attach console listeners to every SW in `ctx` (current + future). Returns a
// mutable array populated as each SW emits — install it BEFORE the first goto
// so install-time logs land in the buffer. `swUrl` tags which SW emitted the
// line: in capture tests two SWs coexist briefly and one dies, so callers
// must filter to the surviving SW before comparing against the wire.
function captureSwConsole(ctx: BrowserContext): SwConsoleLine[] {
    const lines: SwConsoleLine[] = [];
    const attach = (sw: Worker) =>
        sw.on('console', (msg) =>
            lines.push({ type: msg.type(), text: msg.text(), swUrl: sw.url() })
        );
    ctx.serviceWorkers().forEach(attach);
    ctx.on('serviceworker', attach);
    return lines;
}

const IDENTITY_FIELDS = [
    'assetType',
    'status',
    'reason',
    'fileKey',
    'expectedHashes',
    'actualHash',
];

function eventIdentity(event) {
    return JSON.stringify(IDENTITY_FIELDS.map((f) => event[f] ?? null));
}

type Verdict = Record<string, unknown> & { batchId?: string };

async function eventsByBatchId(page: Page): Promise<Map<string, Verdict[]>> {
    // `verificationResults` is the logical name; the physical IDB object
    // store is `verificationResults2` (per storage/index.js SCHEMA).
    const verdicts = (await readStore(page, 'verificationResults2')) as Verdict[];
    const byId = new Map<string, Verdict[]>();
    for (const v of verdicts) {
        if (!v.batchId) continue;
        const list = byId.get(v.batchId) ?? [];
        list.push(v);
        byId.set(v.batchId, list);
    }
    return byId;
}

async function readStore(page: Page, storeName, predicate = null, { timeout = 5_000 } = {}) {
    const doRead = () =>
        page.evaluate((name) => {
            return new Promise((resolve, reject) => {
                const open = indexedDB.open('AppSecurity');
                open.onsuccess = () => {
                    const db = open.result;
                    const req = db.transaction(name, 'readonly').objectStore(name).getAll();
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                };
                open.onerror = () => reject(open.error);
            });
        }, storeName);

    if (!predicate) {
        return doRead();
    }
    let rows = [];
    await expect
        .poll(
            async () => {
                rows = await doRead();
                return predicate(rows);
            },
            { timeout }
        )
        .toBe(true);
    return rows;
}

// Settings uses out-of-line keys, so getAll() can't distinguish
// EVENTS_RETRY_STATE_KEY from LOGS_RETRY_STATE_KEY (same value shape).
async function readSettingsKey(
    page: Page,
    key: string,
    predicate: ((val: unknown) => boolean) | null = null,
    { timeout = 5_000 } = {}
) {
    const doRead = () =>
        page.evaluate(
            ({ k }) => {
                return new Promise((resolve, reject) => {
                    const open = indexedDB.open('AppSecurity');
                    open.onsuccess = () => {
                        const db = open.result;
                        const req = db
                            .transaction('settings', 'readonly')
                            .objectStore('settings')
                            .get(k);
                        req.onsuccess = () => resolve(req.result ?? null);
                        req.onerror = () => reject(req.error);
                    };
                    open.onerror = () => reject(open.error);
                });
            },
            { k: key }
        );

    if (!predicate) {
        return doRead();
    }
    let val = null;
    await expect
        .poll(
            async () => {
                val = await doRead();
                return predicate(val);
            },
            { timeout }
        )
        .toBe(true);
    return val;
}

function expectValidShape(telemetryPost) {
    expect(typeof telemetryPost.appVersion).toBe('string');
    expect(telemetryPost.appVersion.length).toBeGreaterThan(0);
    expect(typeof telemetryPost.installationTime).toBe('number');
    expect(telemetryPost.installationTime).toBeGreaterThan(0);
    expect(telemetryPost.origin).toMatch(/^https?:\/\//);
    expect(telemetryPost.userAgent).toBeTruthy();
    expect(telemetryPost.sentAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
}

function expectHashMismatchEvent(event) {
    expect(event).toBeDefined();
    expect(event?.reason).toBe('HASH_MISMATCH');
    expect(event?.expectedHashes?.length).toBeGreaterThan(0);
    expect(event?.actualHash).toBeTruthy();
    expect(event?.occurrenceCount).toBeGreaterThanOrEqual(1);
}

async function waitForCaptures(
    swHelper: SWHelper,
    endpointPath,
    predicate = (p) => p.length >= 1,
    { timeout = 10_000 } = {}
) {
    let telemetryPosts = [];
    await expect
        .poll(
            async () => {
                telemetryPosts = await listCapturesAt(swHelper, endpointPath);
                return predicate(telemetryPosts);
            },
            { timeout }
        )
        .toBe(true);
    return telemetryPosts;
}

async function listCapturesAt(swHelper: SWHelper, endpointPath) {
    const entries = await swHelper.getServerResponses();
    return entries
        .filter((e) => e.result === 'capture' && e.requestPath === endpointPath && e.body)
        .map((e) => ({
            ...JSON.parse(e.body),
            receivedAt: e.receivedAt,
            statusCode: e.statusCode,
        }));
}

test.describe('telemetry pipeline', () => {
    let swConsole: SwConsoleLine[];

    test.beforeEach(async ({ page, context, swHelper }) => {
        swConsole = captureSwConsole(context);
        await swHelper.setServerTestParameters({ saveResponses: true });
        await page.goto('/telemetry.html');
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
        await swHelper.waitForServiceWorkerActivation();
    });

    test('tampered subresource triggers FILE_UNTRUSTED POST at the manifest events endpoint', async ({
        page,
        swHelper,
    }) => {
        await swHelper.setServerTestParameters({
            intercept: { pattern: '**/dappfence.js', formula: 'default' },
        });
        await page.goto('/telemetry.html');
        await page.waitForURL(/.*\/sw-api/);

        const telemetryPosts = await waitForCaptures(swHelper, '/capture/events', (posts) =>
            posts.some((p) =>
                p.events.some((e) => e.status === 'FILE_UNTRUSTED' && e.fileKey === '/dappfence.js')
            )
        );
        telemetryPosts.forEach(expectValidShape);

        const tamperedEvent = telemetryPosts
            .flatMap((e) => e.events)
            .find((e) => e.status === 'FILE_UNTRUSTED' && e.fileKey === '/dappfence.js');
        expectHashMismatchEvent(tamperedEvent);

        const configHits = await listCapturesAt(swHelper, '/capture/events-config');
        expect(configHits).toEqual([]);
    });

    test('tampered manifest reports MANIFEST_UNTRUSTED using the cached manifest URL', async ({
        page,
        swHelper,
    }) => {
        test.setTimeout(30_000);
        // Tamper both a subresource (so the verifier escalates) and the
        // manifest (so the re-fetch fails signature verification). The cached
        // manifest supplies the telemetry URL; the re-fetched tampered manifest
        // produces the MANIFEST_UNTRUSTED verdict.
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: [
                { pattern: '**/dappfence.js', formula: 'default' },
                { pattern: '**/telemetry-manifest.json', formula: 'default' },
            ],
        });
        await page.goto('/telemetry.html');
        await page.waitForURL(/.*\/sw-api/);

        await waitForCaptures(
            swHelper,
            '/capture/events',
            (ps) => ps.some((p) => p.events.some((e) => e.status === 'MANIFEST_UNTRUSTED')),
            { timeout: 10_000 }
        );
    });

    test('priority (violation) short-circuits the ceiling and ships quickly', async ({
        page,
        swHelper,
    }) => {
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: { pattern: '**/jquery-3.7.1.min.js', formula: 'default' },
        });
        const navStart = Date.now();
        await page.goto('/telemetry.html');
        await page.waitForURL(/.*\/sw-api/);

        await waitForCaptures(swHelper, '/capture/events');
        const elapsed = Date.now() - navStart;

        // Priority bypass: ship on next tick instead of waiting the full
        // CEILING_MS=3000. Generous for CI load — well under 10s is enough to
        // confirm we aren't hitting the ceiling path.
        expect(elapsed).toBeLessThan(10_000);
    });

    test('every SW console line ships to logsEndpoint', async ({ swHelper }, testInfo) => {
        // Past the sender's drain tick + in-flight POST, short of the 3s grace release.
        await new Promise((r) => setTimeout(r, 5_000));

        // Capture tests install two SWs and the earlier one dies first; we check the second one
        const isCaptureVariant = testInfo.project.name.startsWith('simple-app-sw-capture');
        const swLines = isCaptureVariant
            ? swConsole.filter((m) => m.swUrl.includes('appSW='))
            : swConsole;

        // `logger.local.*` lines emit to console (same prefix as regular logger
        // calls) but deliberately skip the telemetry buffer — SW-plumbing traces
        // and telemetry-pipeline internals opt out of their own drain to avoid
        // amplification loops. The console→wire assertion below must exclude
        // them. The unit test in logger.test.js locks in the "skipBuffer"
        // invariant; this list mirrors each `logger.local.*` call site in the
        // SW source one-to-one. Adding a `logger.local.*` call means adding a
        // line here; the grep `logger\.local\.` under packages/dappfence/src
        // should stay in lockstep with this list.
        const LOCAL_ONLY_PATTERNS = [
            // sw/main.js
            /^Security SW fetch$/,
            // sw/api-handler.js
            /^Serving status endpoint$/,
            /^Status report:/,
            // sw/fetch-handler.js
            /^applyIntegrityPolicy for url /,
            /^Request: /, // emitted with %c styling; prefix already stripped
            /^Handling API endpoint:/,
            // sw/appsw-hooks.js
            /^event type /,
            // sw/security-processor.js
            /^reportAfterFetch clientId=/,
            /^reportOnClientRequest clientId=/,
            /^reportOnPageLoad clientId=/,
            /^reportOnSync lastChance=/,
            // sw/manifest/manifest-service.js — note: manifest-loader.js logs
            // "Resolved manifest from network …" via `logger.log` (buffered,
            // ships to wire), so this pattern must match only the `.local.log`
            // shape "Resolved manifest <ver> with mode <mode>".
            /^Resolved manifest \S+ with mode /,
            // sw/manifest/manifest-loader.js — cache-hit trace swapped to
            // `logger.local.log` by the permissive-normalization commit on
            // feat/sw-signed-envelope; a harmless no-op on lower branches
            // where the line is still `logger.debug` (below default level).
            /^Resolved manifest from cache /,
            // sw/telemetry/event-stream.js
            /^telemetry POST failed status=/,
            /^telemetry POST threw:/,
            /^\[[a-z-]+\] resolveManifest threw:/,
            // sw/telemetry/stream-driver.js
            /^\[[a-z-]+\] sendLoop: canRun=false;/,
            /^\[[a-z-]+\] sendLoop: backoff active,/,
            /^\[[a-z-]+\] init threw:/,
            /^\[[a-z-]+\] sendLoop: nothing waiting;/,
            /^\[[a-z-]+\] unknown tryToSend result:/,
            /^\[[a-z-]+\] send tick threw:/,
            /^\[[a-z-]+\] sync\.register failed:/,
            // sw/telemetry/task-manager.js
            /^\[tm\] keepalive released$/,
            /^\[tm\] attach skipped:/,
            /^\[tm\] hopped to sync;/,
            /^\[tm\] hop skipped:/,
            /^\[tm\] hopped;/,
            // sw/telemetry/log-stream.js
            /^\[[a-z-]+\] POST failed status=/,
            /^\[[a-z-]+\] POST threw:/,
            /^\[[a-z-]+\] dropped one log entry larger than the keepalive quota$/,
            // sw/storage/telemetry-batches-store.js
            /^telemetryBatchesStore\.createBatch: no unclaimed verdicts$/,
            /^Error reading retry key for stream:/,
            /^telemetryBatchesStore\.purge: rate-limited;/,
            /^telemetryBatchesStore\.purge: no stale sent batches$/,
        ];
        const isLocalOnly = (body: string) => LOCAL_ONLY_PATTERNS.some((re) => re.test(body));

        // Strip the [ts] [context] prefix so the console body is the raw first arg.
        const LOGGER_PREFIX = /^(?:%c)?\[\d{2}:\d{2}:\d{2}\.\d{3}] \[DappFence SW] /;
        const consoleBodies = swLines
            .filter((m) => LOGGER_PREFIX.test(m.text))
            .map((m) => ({ type: m.type, body: m.text.replace(LOGGER_PREFIX, '') }))
            .filter(({ body }) => !isLocalOnly(body));

        // Wire side — expand dedup counts so one wire entry per console line.
        const envelopes = await listCapturesAt(swHelper, '/capture/logs');
        const wireBodies = envelopes
            .flatMap((e) => e.logs)
            .filter(({ message }) => typeof message === 'string' && message.length > 0)
            .flatMap(({ level, message, occurrenceCount = 1 }) =>
                Array(occurrenceCount).fill({
                    type: level === 'warn' ? 'warning' : level,
                    body: message.replace(/^%c/, ''),
                })
            );

        // With withDebugLog plugging the log-stream's own feedback loop, a quiet
        // SW produces no new entries after the final flush — so console and
        // wire must be a 1:1 match. Both sinks receive the same args, but
        // serialize non-primitive args differently: wire JSON.stringify's
        // (`{"a":1}`) while Chromium's console inspector uses JS-literal format
        // (`{a: 1}`). The two diverge at the first `{` / `[`, so compare only
        // the leading primitive prefix — enough to confirm every console line
        // maps to a wire entry at the right position with the right level.
        expect(consoleBodies).toHaveLength(wireBodies.length);
        const labelPrefix = (s: string) => {
            const idx = s.search(/[{[]/);
            return idx === -1 ? s : s.slice(0, idx);
        };
        for (let i = 0; i < consoleBodies.length; i++) {
            expect(consoleBodies[i].type).toBe(wireBodies[i].type);
            expect(labelPrefix(consoleBodies[i].body)).toBe(labelPrefix(wireBodies[i].body));
        }
        expect(envelopes.length).toBeGreaterThan(0);
        envelopes.forEach(expectValidShape);
        expect(wireBodies.length).toBeGreaterThan(0);
    });

    test('logs stream ships when the events stream is 500ing (per-stream backoff)', async ({
        page,
        swHelper,
    }) => {
        // Tamper a subresource so there's a real event verdict to batch, then
        // force /capture/events to 500 — the logs stream must ship anyway.
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: [
                { pattern: '**/dappfence.js', formula: 'default' },
                { pattern: '/capture/events', formula: 'unchanged', statusCode: 500 },
            ],
        });
        await page.goto('/telemetry.html');
        await page.waitForURL(/.*\/sw-api/);

        await waitForCaptures(swHelper, '/capture/events', (ps) =>
            ps.some((p) => p.statusCode === 500)
        );

        const logPosts = await waitForCaptures(swHelper, '/capture/logs');
        logPosts.forEach(expectValidShape);
        expect(logPosts[0].logs.length).toBeGreaterThan(0);
        expect(logPosts.every((p) => p.statusCode === 200)).toBe(true);
    });

    test('logs over the 64 KiB keepalive quota still ship after an outage', async ({
        page,
        swHelper,
    }) => {
        // Browsers reject a keepalive fetch whose body exceeds 64 KiB with a
        // TypeError, before anything reaches the network. The logs stream keeps
        // every unsent entry and POSTs them all in one keepalive request, so
        // once the backlog passes 64 KiB no attempt can ever succeed.
        test.setTimeout(150_000);
        const KEEPALIVE_QUOTA_BYTES = 64 * 1024;
        const MARKER = 'keepalive-quota-probe';
        // Each request buffers ~5 URL-bearing lines; stay under the logger's
        // 500-entry ring buffer (BUFFER_CAP) so no entry is dropped before the
        // stream drains it. 60 requests is still several times the quota.
        const REQUESTS = 60;
        const markerIndex = new RegExp(`${MARKER}-(\\d+)`);

        // 1. Fail the logs endpoint so the stream accumulates its backlog.
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: [{ pattern: '/capture/logs', formula: 'unchanged', statusCode: 500 }],
        });

        // 2. Each same-origin fetch() makes the SW log its full URL through
        //    logger.log (buffered). A ~900-char query makes each entry ~1 KB, so
        //    the backlog is ~300 KB. NOTE: relies on URLs reaching the logs
        //    buffer; revisit when URL logging is moved to logger.local.
        await page.evaluate(
            async ({ marker, count }) => {
                const pad = 'x'.repeat(900);
                await Promise.allSettled(
                    Array.from({ length: count }, (_, i) => fetch(`/${marker}-${i}?${pad}`))
                );
            },
            { marker: MARKER, count: REQUESTS }
        );

        // Sanity: the SW really produced more than the quota in marker log lines.
        await expect
            .poll(
                () =>
                    swConsole
                        .filter((m) => m.text.includes(MARKER))
                        .reduce((sum, m) => sum + m.text.length, 0),
                { timeout: 10_000 }
            )
            .toBeGreaterThan(KEEPALIVE_QUOTA_BYTES);

        // Wait for at least one failed logs attempt (500, or the keepalive TypeError).
        await expect
            .poll(
                () => swConsole.some((m) => /\[logs\] POST (failed status=|threw:)/.test(m.text)),
                { timeout: 15_000 }
            )
            .toBe(true);

        // 3. Recover the endpoint.
        await swHelper.setServerTestParameters({ intercept: [] });

        // 4. Keep the SW busy (each fetch schedules a send) and wait for every
        //    marker entry to arrive. 90s covers the 60s backoff cap plus jitter.
        const lastPostErrors = () =>
            swConsole
                .filter((m) => /\[logs\] POST (failed status=|threw:)/.test(m.text))
                .slice(-3)
                .map((m) => m.text.split('\n')[0])
                .join('\n');
        try {
            await expect
                .poll(
                    async () => {
                        await page.evaluate(() =>
                            fetch('/telemetry.html', { cache: 'no-store' }).then(
                                () => {},
                                () => {}
                            )
                        );
                        const shipped = new Set();
                        for (const post of await listCapturesAt(swHelper, '/capture/logs')) {
                            if (post.statusCode !== 200) continue;
                            for (const { message } of post.logs) {
                                const match = markerIndex.exec(message);
                                if (match) shipped.add(match[1]);
                            }
                        }
                        return shipped.size;
                    },
                    { timeout: 90_000, intervals: [2_000] }
                )
                .toBe(REQUESTS);
        } catch (error) {
            (error as Error).message +=
                `\nLast logs POST errors in the SW console:\n${lastPostErrors()}`;
            throw error;
        }

        // Every logs POST that reached the server fits the keepalive quota.
        const logBodies = (await swHelper.getServerResponses()).filter(
            (e) => e.result === 'capture' && e.requestPath === '/capture/logs' && e.body
        );
        for (const { body } of logBodies) {
            expect(new TextEncoder().encode(body ?? '').length).toBeLessThanOrEqual(
                KEEPALIVE_QUOTA_BYTES
            );
        }
    });
});

test.describe('telemetry pipeline (REPORTING mode)', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await page.goto('/telemetry-reporting.html');
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
        await swHelper.waitForServiceWorkerActivation();
    });

    test('tampered subresource ships FILE_UNTRUSTED without redirecting to warning', async ({
        page,
        swHelper,
    }) => {
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: { pattern: '**/dappfence.js', formula: 'default' },
        });
        await page.goto('/telemetry-reporting.html');
        // REPORTING mode: no redirect to the warning page.
        await expect(page).toHaveURL(/\/telemetry-reporting\.html/);

        const telemetryPosts = await waitForCaptures(
            swHelper,
            '/capture/events-reporting',
            (posts) =>
                posts.some((p) =>
                    p.events.some(
                        (e) => e.status === 'FILE_UNTRUSTED' && e.fileKey === '/dappfence.js'
                    )
                )
        );
        telemetryPosts.forEach(expectValidShape);

        const tamperedEvent = telemetryPosts
            .flatMap((p) => p.events)
            .find((e) => e.status === 'FILE_UNTRUSTED' && e.fileKey === '/dappfence.js');
        expectHashMismatchEvent(tamperedEvent);

        const configHits = await listCapturesAt(swHelper, '/capture/events-config-reporting');
        expect(configHits).toEqual([]);
    });

    test('repeated violation across tabs accumulates occurrenceCount', async ({
        page,
        swHelper,
    }) => {
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: { pattern: '**/dappfence.js', formula: 'default' },
        });
        await page.goto('/telemetry-reporting.html');
        await expect(page).toHaveURL(/\/telemetry-reporting\.html/);

        // Second tab hits the same tampered file. Dedup key excludes clientId,
        // so N tabs collapse into events whose occurrenceCount summed is ≥ N.
        const page2 = await swHelper.newPage('telemetry-tab-2');
        await page2.goto('/telemetry-reporting.html');
        await expect(page2).toHaveURL(/\/telemetry-reporting\.html/);

        await waitForCaptures(
            swHelper,
            '/capture/events-reporting',
            (ps) => {
                const total = ps
                    .flatMap((env) => env.events)
                    .filter((e) => e.status === 'FILE_UNTRUSTED' && e.fileKey === '/dappfence.js')
                    .reduce((sum, e) => sum + e.occurrenceCount, 0);
                return total >= 2;
            },
            { timeout: 15_000 }
        );
    });
});

// Standalone — doesn't share the pipeline describe's beforeEach because the
// intercept must be set BEFORE the SW first registers and fetches the manifest.
test('events ship to config URL when no manifest is cached', async ({ page, swHelper }) => {
    test.setTimeout(30_000);
    await swHelper.setServerTestParameters({
        saveResponses: true,
        intercept: {
            pattern: '**/telemetry-manifest.json',
            formula: 'empty',
            statusCode: 500,
        },
    });
    await page.goto('/telemetry.html');
    await page.waitForURL(/.*\/sw-api/);

    await waitForCaptures(swHelper, '/capture/events-config', (posts) =>
        posts.some((p) => p.events.some((e) => e.status === 'MANIFEST_UNTRUSTED'))
    );

    const manifestHits = await listCapturesAt(swHelper, '/capture/events');
    expect(manifestHits).toEqual([]);

    // The bootstrap script tag has `data-events-endpoint` but no
    // `data-logs-endpoint`, so with no cached manifest the logs stream has
    // no endpoint at all and must stay silent on both the manifest URL and
    // any config fallback URL.
    const logsManifestHits = await listCapturesAt(swHelper, '/capture/logs');
    expect(logsManifestHits).toEqual([]);
    const logsConfigHits = await listCapturesAt(swHelper, '/capture/logs-config');
    expect(logsConfigHits).toEqual([]);
});

/*
 * Observational: how long does the SW survive under persistent 500 failures?
 *
 * Chromium gives a SW ~30s idle before termination; waitUntil + fetch events
 * can extend that. These tests force /capture/events to 500 so every ship
 * fails, then measure wall time to SW close under two conditions:
 *   A. Tab stays on /telemetry.html with periodic fetches generating events.
 *   B. Tab navigates to about:blank — SW has waiting batches but no activity.
 *
 * Timings are logged, not asserted precisely; we only check SW eventually
 * closes so the test terminates.
 */
test.describe('500-survival (observational)', () => {
    test.setTimeout(5 * 60 * 1000);

    test.beforeEach(async ({ page, swHelper }) => {
        test.skip(
            !process.env.RUN_SURVIVAL_TESTS,
            'observational timing probe; opt in via RUN_SURVIVAL_TESTS=1'
        );
        await page.goto('/telemetry.html');
        await swHelper.waitForServiceWorkerActivation();
    });

    async function force500AndTamper(swHelper: SWHelper) {
        await swHelper.setServerTestParameters({
            saveResponses: true,
            intercept: [
                { pattern: '**/dappfence.js', formula: 'default' },
                { pattern: '/capture/events', formula: 'unchanged', statusCode: 500 },
            ],
        });
    }

    async function pickActiveSw(swHelper: SWHelper): Promise<ServiceWorkerWithClose> {
        const sws = await swHelper.waitForServiceWorkers(1);
        return sws[sws.length - 1];
    }

    test('A: tab open with periodic activity — SW lifetime under failing sends', async ({
        page,
        swHelper,
    }) => {
        await force500AndTamper(swHelper);
        await page.reload();
        // PROTECTED mode redirects to warning page on the tampered subresource.
        await page.waitForURL(/.*\/sw-api/);

        const sw = await pickActiveSw(swHelper);
        const start = Date.now();

        // Keep the SW busy with periodic fetches from the page. Each triggers
        // reportAfterFetch → onEvent → cycle attempt → 500 → retry schedule.
        const activityHandle = page.evaluate(async () => {
            for (let i = 0; i < 60; i++) {
                try {
                    await fetch('/api/test-responses', { cache: 'no-store' });
                } catch {
                    // ignore
                }
                await new Promise((r) => setTimeout(r, 1000));
            }
        });

        await sw.waitUntilClosed(3 * 60 * 1000).catch(() => {});
        const elapsedMs = Date.now() - start;
        console.log(`[survival A] SW alive ${(elapsedMs / 1000).toFixed(1)}s under activity`);
        expect(elapsedMs).toBeGreaterThan(0);
        await activityHandle.catch(() => {});
    });

    test('B: navigate to about:blank — SW lifetime with no page activity', async ({
        page,
        swHelper,
    }) => {
        await force500AndTamper(swHelper);
        await page.reload();
        await page.waitForURL(/.*\/sw-api/);

        const sw = await pickActiveSw(swHelper);
        const start = Date.now();

        // Navigate away: no more fetches hit the SW. Waiting batches sit in
        // IDB; cycle exits idle; keepalive winds down after grace.
        await page.goto('about:blank');

        await sw.waitUntilClosed(3 * 60 * 1000).catch(() => {});
        const elapsedMs = Date.now() - start;
        console.log(`[survival B] SW alive ${(elapsedMs / 1000).toFixed(1)}s with no activity`);
        expect(elapsedMs).toBeGreaterThan(0);
    });
});

/*
 * Batching mechanics — observed via telemetryBatches IDB rows + envelope POSTs.
 *
 * Good case: a page load produces exactly one batch row and one POST carrying
 * every event.
 *
 * Failure case: with /capture/events returning 500, batches accumulate unsent
 * in IDB. Once the endpoint recovers, a single POST ships the union of every
 * previously-unsent batch's events and flips them all to sentAt.
 */

test.describe('batching mechanics', () => {
    test.beforeEach(async ({ swHelper }) => {
        await swHelper.setServerTestParameters({ saveResponses: true });
    });

    test('multiple events share a single POST (batching aggregates)', async ({
        page,
        swHelper,
    }, testInfo) => {
        test.skip(
            testInfo.project.name.startsWith('simple-app-sw-capture'),
            'the reload of the SW produces an extra install cycle that ships separately, splitting the POST'
        );
        await page.goto('/telemetry.html');
        await swHelper.waitForServiceWorkerActivation();
        // Reload immediately: the install-time cycle is still collecting when
        // the reload's subresource verdicts arrive, so they end up in the
        // SAME cycle. One-page load → one POST, matching the batching intent.
        await page.reload();

        const posts = await waitForCaptures(swHelper, '/capture/events', (ps) => ps.length >= 1);
        expect(posts.length).toBe(1);
        const burst = posts[0];
        expect(burst.events.length).toBeGreaterThan(1);

        const batches = await readStore(
            page,
            'telemetryBatches',
            (bs) => bs.length >= 1 && bs.every((b) => b.sentAt != null)
        );
        expect(batches.every((b) => b.priority === false)).toBe(true);
        const byBatchId = await eventsByBatchId(page);
        expect(
            new Set(batches.flatMap((b) => byBatchId.get(b.id) ?? []).map(eventIdentity))
        ).toEqual(new Set(burst.events.map(eventIdentity)));
    });

    test('unsent batches ship once the endpoint recovers', async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: { pattern: '/capture/events', formula: 'unchanged', statusCode: 500 },
        });
        await page.goto('/telemetry.html');
        await swHelper.waitForServiceWorkerActivation();
        await swHelper.sendHardReload();
        await page.waitForLoadState('networkidle');
        // Give the executor enough time to form a batch and attempt the (failing) POST.
        await page.waitForTimeout(5_000);

        const unsent = await readStore(
            page,
            'telemetryBatches',
            (bs) => bs.length >= 1 && bs.every((b) => b.sentAt == null),
            { timeout: 15_000 }
        );
        const byBatchIdLocal = await eventsByBatchId(page);
        const unsentKeys = new Set(
            unsent.flatMap((b) => (byBatchIdLocal.get(b.id) ?? []).map(eventIdentity))
        );

        await swHelper.setServerTestParameters({ intercept: [] });
        await swHelper.sendHardReload();

        const posts = await waitForCaptures(swHelper, '/capture/events', (ps) =>
            ps.some((p) => {
                const keys = new Set(p.events.map(eventIdentity));
                return [...unsentKeys].every((k) => keys.has(k));
            })
        );
        const recoveredPost = posts.find((p) => {
            const keys = new Set(p.events.map(eventIdentity));
            return [...unsentKeys].every((k) => keys.has(k));
        });
        expect(recoveredPost).toBeDefined();

        await readStore(
            page,
            'telemetryBatches',
            (bs) => unsent.every((u) => bs.some((b) => b.id === u.id && b.sentAt != null)),
            { timeout: 15_000 }
        );
    });

    /*
     * Natural-heartbeat retry curve: the client's startReportEventsPing fires every
     * 15 s in dev, driving telemetryExecutor.onEvent — which bails during backoff
     * and ships otherwise. Several failed attempts should accumulate retry state
     * exponentially; once the endpoint recovers, the next heartbeat merges every
     * previously-unsent batch into one POST and resets retry state. Takes ~60-90 s.
     */
    test('exponential backoff accumulates and ships everything on recovery', async ({
        page,
        swHelper,
    }) => {
        test.skip(
            !process.env.RUN_RETRY_TESTS,
            'retry curve, driven by the 15 s heartbeat; opt in via RUN_RETRY_TESTS=1'
        );
        test.setTimeout(3 * 60 * 1000);

        await swHelper.setServerTestParameters({
            intercept: { pattern: '/capture/events', formula: 'unchanged', statusCode: 500 },
        });
        await page.goto('/telemetry.html');
        await swHelper.waitForServiceWorkerActivation();

        // Wait for the heartbeat to drive several failed attempts.
        await readSettingsKey(
            page,
            'EVENTS_RETRY_STATE_KEY',
            (state: { attemptNumber?: number } | null) =>
                !!state && (state.attemptNumber ?? 0) >= 2,
            { timeout: 60_000 }
        );

        const unsent = await readStore(
            page,
            'telemetryBatches',
            (bs) => bs.length >= 1 && bs.every((b) => b.sentAt == null)
        );
        const byBatchIdLocal = await eventsByBatchId(page);
        const unsentKeys = new Set(
            unsent.flatMap((b) => (byBatchIdLocal.get(b.id) ?? []).map(eventIdentity))
        );
        expect(unsentKeys.size).toBeGreaterThan(0);

        // Recover the endpoint. Next heartbeat (within 15 s + current backoff)
        // triggers a cycle whose single POST ships every accumulated event.
        await swHelper.setServerTestParameters({ intercept: [] });

        // Wait for recovery: the retry state resetting to attemptNumber=0 is
        // the signal that a POST succeeded. Can't use waitForCaptures matching
        // on event keys here because FAILED POSTs also carry those keys (SW is
        // trying to ship them, server captures the body before responding 500).
        await readSettingsKey(
            page,
            'EVENTS_RETRY_STATE_KEY',
            (state: { attemptNumber?: number } | null) =>
                !!state && (state.attemptNumber ?? -1) === 0,
            { timeout: 90_000 }
        );

        await readStore(
            page,
            'telemetryBatches',
            (bs) => unsent.every((u) => bs.some((b) => b.id === u.id && b.sentAt != null)),
            { timeout: 15_000 }
        );

        const finalState = (await readSettingsKey(page, 'EVENTS_RETRY_STATE_KEY')) as {
            attemptNumber: number;
            nextAttemptAt: number;
        } | null;
        expect(finalState).not.toBeNull();
        expect(finalState.attemptNumber).toBe(0);
        expect(finalState.nextAttemptAt).toBe(0);

        // Backoff curve: validate server-side intervals between successive
        // failed POST attempts. The 15 s heartbeat is a floor; exponential
        // backoff pushes later intervals higher once base > heartbeat.
        const allPosts = await listCapturesAt(swHelper, '/capture/events');
        const failedPosts = allPosts.filter((p) => p.statusCode === 500);
        const recoveryPosts = allPosts.filter((p) => p.statusCode === 200);
        expect(failedPosts.length).toBeGreaterThanOrEqual(2);
        expect(recoveryPosts.length).toBe(1);

        const failedServerTimes = failedPosts.map((p) => p.receivedAt);
        const failedIntervals = failedServerTimes.slice(1).map((t, i) => t - failedServerTimes[i]);
        console.log(`[backoff] failed-attempt intervals (ms): ${failedIntervals.join(', ')}`);
        for (const dt of failedIntervals) {
            expect(dt).toBeGreaterThanOrEqual(10_000); // heartbeat is 15 s, allow some slack
        }
    });
});

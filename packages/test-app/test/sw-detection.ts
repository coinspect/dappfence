/**
 * Cross-browser service-worker observer.
 *
 *
 * PUBLIC SHAPE
 * ============
 * createSwObserver() returns either a ChromiumSwObserver or a FirefoxSwObserver.
 * Both expose the same API:
 *   - on('serviceworker', sw => …)          — one call per new SW
 *   - sw.on('console', msg => …)            — SW console.log / warn / error
 *   - sw.on('close', () => …)               — fires when SW reaches 'redundant'
 *   - sw.waitForClose(timeoutMs)            — awaitable form of 'close'
 *   - serviceWorkers()                      — snapshot of currently-known SWs
 *   - stop()                                — teardown
 *
 *
 * WHY TWO MECHANISMS (and not one)
 * ================================
 * Each observer internally composes TWO sources:
 *     1. LIFECYCLE (when a SW exists, when it dies) → a dedicated invisible
 *        "detection tab" that uses only W3C spec APIs.
 *     2. CONSOLE (what the SW logs to console)      → engine-specific debugger
 *        channel. Chromium uses Playwright's native Worker handle; Firefox
 *        uses our own Mozilla Remote Debugging Protocol client over a Unix
 *        socket.
 *
 * The composition is deliberate. The history that led here is worth reading
 * before changing this file, because every piece has a real reason.
 *
 *
 * -------- Why not just use Playwright's native `context.on('serviceworker')`?
 *
 * Chromium's native event has two problems in our test suite:
 *   (a) Playwright auto-attaches to every SW via CDP on context creation
 *       (`Target.setAutoAttach(…)`), regardless of whether we subscribe.
 *       The auto-attach alters SW lifecycle timing (debugged workers are
 *       kept alive and don't GC on their natural schedule). Historically
 *       this has produced flaky cross-test behavior.
 *   (b) It's Chromium-only. `context.on('serviceworker')` never fires on
 *       Firefox (Playwright docs: "Service workers are only supported on
 *       Chromium-based browsers").
 *
 * So we needed a Firefox lifecycle mechanism anyway, and the Chromium one
 * has its own race issues — using the SAME spec-based mechanism on both
 * engines gives us one story, uniform semantics, race-free.
 *
 *
 * -------- Why not just use Firefox's RDP for lifecycle too (pure RDP)?
 *
 * Mozilla's RDP exposes SW state only as:
 *   - `registration-changed` — a bare "something changed" event on a
 *     serviceWorkerRegistration actor, with no payload.
 *   - `root.listServiceWorkerRegistrations` — a pull-on-event snapshot RPC.
 *
 * There is no "a new SW was created" push event, no per-state-transition
 * signal, and no ack on the event stream. To learn what changed we must
 * re-poll. Between our poll call and the response, the registration's
 * slots may have mutated again. In the sw-capture pattern (a SW that
 * re-registers itself with a different scriptURL during its install
 * handler), this means we can miss the register SW entirely — it only
 * exists in a slot for ~100ms, our re-list may come back after SW_B has
 * already taken over.
 *
 * Mozilla's own Firefox DevTools (see workers-listener.js in the firefox
 * source extracted from omni.ja) subscribes to the same bare events we
 * do. What makes DevTools' Application panel look reliable is likely a
 * combination of (1) persistent connection from before anything exists
 * and (2) actor attach side-effects that artificially hold SWs alive via
 * `activeWorker.attachDebugger()`. Either way it's a lot of mechanism
 * for one small race, and it still only observes the active slot, not
 * transient install/waiting states.
 *
 * We spiked pure RDP lifecycle at length — see git history if you want
 * the receipts. It worked for most tests but had a deterministic flake
 * on sw-capture-firefox-front-page under load (~1 in 12 runs), caused
 * exactly by the race described above.
 *
 *
 * -------- Why the spec-based detection tab IS race-free on both engines
 *
 * The spec mandates:
 *   - `ServiceWorker.state` transitions through installing → installed →
 *     activating → activated → redundant, in that order.
 *   - `statechange` events on a ServiceWorker object fire SYNCHRONOUSLY,
 *     once per transition. No coalescing allowed.
 *   - Spec-conformant engines must fire every transition, including for
 *     ultra-short-lived workers.
 *
 * Reading SW state through spec APIs is PUSH-per-transition on any
 * engine that implements the spec correctly (Chromium, Firefox, WebKit).
 * It is immune to CDP/RDP/Juggler auto-attach timing, protocol churn,
 * and the Firefox actor-destruction-on-state-change problem.
 *
 * The detection tab:
 *   - Opens one extra Playwright page per test in the context.
 *   - page.route+fulfill serves a tiny inline watcher script (no dev-server).
 *   - Watcher reads getRegistrations() + attaches statechange listeners.
 *   - page.exposeFunction pushes events back to Node.
 *   - Zero SUT page footprint (SUT is a different realm).
 *
 *
 * -------- Why CONSOLE still needs the engine-specific channel
 *
 * SW console.log output happens in the SW's own worker thread. It is NOT
 * emitted to any Page/BrowsingContext console, so it never flows through
 * page.on('console'). The only way to intercept it is via the engine's
 * debugger protocol.
 *
 *   - Chromium: Playwright has already auto-attached each SW as a Worker
 *     (the cost is paid whether we use it or not). We grab the handle via
 *     `context.on('serviceworker')` and subscribe `s.on('console')`. The
 *     auto-attach timing concerns above are for LIFECYCLE events; for
 *     console the Worker handle is fine.
 *
 *   - Firefox: no equivalent Playwright API. We open our own Unix-socket
 *     RDP connection and do a Fission walk for each URL
 *     (listProcesses → getTarget → listWorkers → getTarget → consoleActor →
 *     startListeners). On stop() we detach loudly so Firefox can tear down
 *     the previous test's workers before the next test's observer connects.
 *
 *
 * -------- How the two sources are correlated
 *
 * URL. Both sides identify SWs by their scriptURL, so the handshake is:
 *     detectionTab.onCreated(url)
 *        → observer creates ObservedServiceWorker keyed by url
 *        → observer tells console source "attach for this url"
 *        → console source finds the matching worker (chromium: by url on
 *          the already-received Worker handle; firefox: by URL match on
 *          listWorkers across content processes) and routes its
 *          console messages into the observed-sw.
 *
 *     detectionTab.onRedundant(url)
 *        → observer fires 'close' on the observed-sw
 *        → observer tells console source to detach for that url
 *
 * No ids, no tokens, no extra correlation plumbing. Each test's detection
 * tab is naturally scoped to its own context by spec semantics; the
 * console source is explicitly scoped to the URLs the detection tab
 * surfaced. If two contexts have the same scriptURL the stopListeners on
 * stop() keeps previous tests' workers from lingering.
 *
 *
 * ERROR DISCIPLINE
 * ================
 * On unexpected RDP shapes (missing actors, unknown packet types during
 * critical setup), the Firefox RDP code throws so a Firefox roll that
 * changes the protocol surface produces a clear error rather than silent
 * degradation. Expected transients (e.g. a content process dying between
 * listProcesses and getTarget) are swallowed with a one-line warn.
 *
 * Tested against: Playwright 1.60, Chromium (built-in), Firefox 150.0.2.
 */
import type { BrowserContext, ConsoleMessage, Worker } from '@playwright/test';
import { EventEmitter } from 'node:events';
import * as net from 'node:net';

/* ======================= Public interface ======================= */

export interface SwConsoleMessage {
    text(): string;
    type(): string;
}

export interface ObservedServiceWorker {
    url(): string;
    readonly closed: boolean;
    on(event: 'console', listener: (msg: SwConsoleMessage) => void): void;
    on(event: 'close', listener: () => void): void;
    waitForClose(timeoutMs?: number): Promise<void>;
}

export interface SwObserver {
    on(event: 'serviceworker', listener: (sw: ObservedServiceWorker) => void): void;
    serviceWorkers(): ObservedServiceWorker[];
    stop(): Promise<void>;
}

/* ======================== Firefox utilities ======================== */

/**
 * Firefox parallel of CDP's `Page.reload({ ignoreCache: true })` — a reload
 * that bypasses the HTTP cache. Opens a transient RDP connection, resolves
 * the tab via root.listTabs, grabs the TabDescriptor's target, and sends
 * `reload` with `options.force = true` to the windowGlobalTarget actor.
 *
 * SCOPE — important:
 *   This bypasses CACHE and PROXY only. It does NOT bypass the Service
 *   Worker — the SW's fetch handler still runs for the top-level nav.
 *   Firefox's RDP has no documented knob for LOAD_FLAGS_BYPASS_SERVICE_WORKER.
 *   Chromium's `Page.reload({ ignoreCache: true })` is the same semantic (cache
 *   bypass, SW still handles the nav). Neither side matches UI Ctrl-F5.
 *
 *   The MDN behavior cited in sw-force-reload.spec.ts — "Shift-Refresh sets
 *   controller=null and some resources bypass the SW" — is UI-only and
 *   cannot be reproduced through our RDP/CDP automation. The fixme test at
 *   sw-force-reload.spec.ts:51 is the honest record of this gap.
 *
 * Why a separate connection: the main SwObserver's RDP client is shared with
 * lifecycle/console wiring; a reload roundtrip would serialize behind queued
 * SW events. A short-lived connection just for the reload avoids that
 * contention. Cost is one RDP handshake (~5ms); released immediately via the
 * finally block so no debugger hold is left on the tab.
 */
export async function hardReloadFirefoxPage(socketPath: string, pageUrl: string): Promise<void> {
    const client = new FirefoxRdpClient(socketPath);
    try {
        await client.waitConnected();
        await client.waitGreeting();

        // Normalize: Playwright's page.url() may include a trailing slash
        // that root.listTabs omits (or vice versa). Match on prefix after
        // stripping any trailing slash.
        const normalize = (u: string) => u.replace(/\/+$/, '');
        const target = normalize(pageUrl);

        const tabsResp = await client.request('root', { type: 'listTabs' }, 3000);
        const tabs = (tabsResp.tabs as Array<{ actor?: string; url?: string }> | undefined) ?? [];
        // Exclude the composition-mode detection tab — it lives at the same
        // origin and would otherwise be a legitimate match candidate.
        const tab = tabs.find(
            (t) =>
                typeof t.url === 'string' &&
                !t.url.includes(PROBE_PATH) &&
                normalize(t.url) === target
        );
        if (!tab?.actor) {
            throw new Error(
                `hardReloadFirefoxPage: no tab matches "${pageUrl}" in listTabs (found ${tabs.length})`
            );
        }

        // TabDescriptor → windowGlobalTarget. In Firefox 150 the actor is at
        // response.frame.actor. Don't cache this across navigations — Fission
        // can destroy the WindowGlobalTargetActor on cross-origin navigation.
        const tgtResp = await client.request(tab.actor, { type: 'getTarget' }, 3000);
        const wgActor = (tgtResp as { frame?: { actor?: string } }).frame?.actor;
        if (!wgActor) {
            throw new Error(
                'hardReloadFirefoxPage: tabDescriptor.getTarget did not return frame.actor'
            );
        }

        // The `options` wrapper matters: WindowGlobalTargetActor reads
        // `force` from `options`, not from top-level fields. A top-level
        // `force: true` without the wrapper is silently dropped and the
        // reload becomes a plain soft reload (LOAD_FLAGS_NONE). Wrapping
        // force in `options` maps to LOAD_FLAGS_BYPASS_CACHE |
        // LOAD_FLAGS_BYPASS_PROXY — that's the ONLY thing this reload
        // bypasses.
        //
        // IMPORTANT: this is NOT equivalent to the UI's Ctrl-F5. Firefox's
        // RDP has no documented knob for LOAD_FLAGS_BYPASS_SERVICE_WORKER;
        // extra keys in `options` (e.g. bypassServiceWorker) are silently
        // ignored. The SW fetch handler still runs for the top-level nav.
        // True Ctrl-F5 parity would require parent-process chrome JS (via
        // devtools.chrome.enabled), OS-level keystrokes, or unregistering
        // the SW before reloading.
        //
        // The ack resolves on reload INITIATION, not completion. Callers
        // should await page.waitForLoadState after to observe completion.
        await client.request(wgActor, { type: 'reload', options: { force: true } }, 5000);
    } finally {
        client.close();
    }
}

/* =========================== Factory =========================== */

export async function createSwObserver(opts: {
    context: BrowserContext;
    browserName: 'chromium' | 'firefox' | 'webkit';
    /** Required on firefox: per-worker Unix socket path for RDP console. */
    firefoxRdpSocketPath?: string;
    /**
     * Firefox-only. 'pure-rdp' = processDescriptor → watchTargets('service_worker')
     * (default). 'composition' = detection tab + RDP console (legacy fallback).
     * See FirefoxPureRdpObserver docstring. Can also be set via env var
     * SW_OBS_MODE=composition for A/B comparison or regression bisect.
     */
    firefoxMode?: 'composition' | 'pure-rdp';
}): Promise<SwObserver> {
    if (opts.browserName === 'firefox') {
        if (!opts.firefoxRdpSocketPath) {
            throw new Error(
                'createSwObserver: firefoxRdpSocketPath is required for firefox; ' +
                    'pass the --start-debugger-server=<path> launch arg and the same path here.'
            );
        }
        const envMode =
            process.env.SW_OBS_MODE === 'composition'
                ? 'composition'
                : process.env.SW_OBS_MODE === 'pure-rdp'
                  ? 'pure-rdp'
                  : undefined;
        const mode = envMode ?? opts.firefoxMode ?? 'pure-rdp';
        if (mode === 'pure-rdp') {
            // The observer filters SWs to http://localhost:* (any port). The
            // suite spawns per-worker dev-server ports (3333, 3345, 3401, …);
            // a hard-coded port would miss most SWs, and each Playwright worker
            // runs its own Firefox instance so there's no cross-worker leakage.
            const observer = new FirefoxPureRdpObserver(opts.context, opts.firefoxRdpSocketPath);
            await observer.start();
            return observer;
        }
        const observer = new FirefoxSwObserver(opts.context, opts.firefoxRdpSocketPath);
        await observer.start();
        return observer;
    }
    if (opts.browserName === 'webkit') {
        throw new Error('createSwObserver: webkit is not supported');
    }
    const observer = new ChromiumSwObserver(opts.context);
    await observer.start();
    return observer;
}

/* ======================== Shared SW handle ======================== */

class ObservedSwImpl implements ObservedServiceWorker {
    public closed = false;
    private _consoleListeners: ((msg: SwConsoleMessage) => void)[] = [];
    private _closeListeners: (() => void)[] = [];
    // Messages arriving before the first console listener subscribes. Needed
    // because FirefoxSwObserver._admit awaits rdpConsole.attachForUrl (Fission
    // walk + startListeners + getCachedMessages) BEFORE firing swListeners
    // upstream — during that window console packets route into sw.emitConsole
    // with an empty _consoleListeners. Without buffering, the first real logs
    // of a short-lived sw-capture register-SW disappear. Close has the same
    // late-subscribe semantics via `if (this.closed)` replay at construction.
    private _pendingConsole: SwConsoleMessage[] = [];

    constructor(private _url: string) {}

    url(): string {
        return this._url;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: 'console' | 'close', listener: any): void {
        if (event === 'console') {
            const cb = listener as (msg: SwConsoleMessage) => void;
            this._consoleListeners.push(cb);
            // Replay anything buffered before any listener subscribed.
            // Drain into the newly-subscribed listener; subsequent late
            // subscribers get the same backfill until the buffer is empty.
            for (const msg of this._pendingConsole) cb(msg);
            this._pendingConsole = [];
        } else {
            this._closeListeners.push(listener as () => void);
            if (this.closed) (listener as () => void)();
        }
    }

    emitConsole(msg: SwConsoleMessage): void {
        if (this._consoleListeners.length === 0) {
            this._pendingConsole.push(msg);
            return;
        }
        for (const cb of this._consoleListeners) cb(msg);
    }

    emitClose(): void {
        if (this.closed) return;
        this.closed = true;
        for (const cb of this._closeListeners) cb();
    }

    async waitForClose(timeoutMs = 30_000): Promise<void> {
        if (this.closed) return;
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(
                () => reject(new Error(`ObservedServiceWorker.waitForClose timeout: ${this._url}`)),
                timeoutMs
            );
            this._closeListeners.push(() => {
                clearTimeout(t);
                resolve();
            });
        });
    }
}

/* ===================== Detection tab (lifecycle) ===================== */
/*
 * Opens a same-origin invisible page via page.route+fulfill (no dev-server
 * collaboration needed), serves a tiny watcher script that reports every
 * ServiceWorker.state transition back via page.exposeFunction. Zero SUT page
 * footprint. Used on BOTH browsers.
 *
 * `page.route({ times: 1 })` + explicit unroute bounds the context cache side
 * effect (microsoft/playwright#7220) to a single fulfillment.
 */

const PROBE_PATH_GLOB = '**/__df_probe__';
const PROBE_PATH = '/__df_probe__';

const WATCHER_SOURCE = `
(function() {
  const seen = new WeakSet();
  const report = (ev) => { try { window.__dfReport(ev); } catch (_e) {} };

  const observe = (sw) => {
    if (!sw || seen.has(sw)) return;
    seen.add(sw);
    report({ type: 'created', url: sw.scriptURL, state: sw.state });
    sw.addEventListener('statechange', () => {
      report({ type: 'statechange', url: sw.scriptURL, state: sw.state });
    });
  };

  const scan = async () => {
    if (!navigator.serviceWorker) return;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const r of regs) {
        observe(r.installing); observe(r.waiting); observe(r.active);
        r.addEventListener('updatefound', () => observe(r.installing));
      }
    } catch (_e) { /* ignore */ }
  };

  report({ type: 'ready' });
  void scan();
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('controllerchange', () => void scan());
  }
  // Short poll catches SWs that appear via registration-only paths (no event
  // we could hook otherwise). 100ms is well below Firefox's SW idle timeout.
  setInterval(() => void scan(), 100);
})();
`;

type DetectionEvent =
    | { type: 'ready' }
    | { type: 'created'; url: string; state: string }
    | { type: 'statechange'; url: string; state: string };

async function installSwDetectionTab(opts: {
    context: BrowserContext;
    onCreated: (url: string, state: string) => Promise<void> | void;
    onRedundant: (url: string) => void;
}): Promise<{ teardown: () => Promise<void> }> {
    const page = await opts.context.newPage();

    // Note: onCreated is awaited. Playwright's exposeFunction awaits the
    // returned promise before serving the next `__dfReport` call from the
    // page. That gives FirefoxSwObserver._admit time to attach the RDP
    // console actor before any further 'created' events race past.
    await page.exposeFunction('__dfReport', async (ev: DetectionEvent) => {
        if (ev.type === 'created') await opts.onCreated(ev.url, ev.state);
        else if (ev.type === 'statechange' && ev.state === 'redundant') opts.onRedundant(ev.url);
    });

    await page.route(
        PROBE_PATH_GLOB,
        (route) =>
            route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: `<!doctype html><html><head><meta charset="utf-8"><title>df-probe</title></head><body><script>${WATCHER_SOURCE}</script></body></html>`,
            }),
        { times: 1 }
    );
    await page.goto(PROBE_PATH);
    await page.unroute(PROBE_PATH_GLOB);

    let torn = false;
    return {
        teardown: async () => {
            if (torn) return;
            torn = true;
            try {
                await page.close();
            } catch (_e) {
                /* context may already be closed */
            }
        },
    };
}

/* ===================== Chromium observer ===================== */
/*
 * Lifecycle: detection tab (spec).
 * Console:   native context.on('serviceworker') → s.on('console').
 *            Playwright has already auto-attached SWs so grabbing the Worker
 *            handle by URL match is free.
 */

class ChromiumSwObserver implements SwObserver {
    private readonly swByUrl = new Map<string, ObservedSwImpl>();
    private readonly workerByUrl = new Map<string, Worker>();
    private readonly swListeners: ((sw: ObservedServiceWorker) => void)[] = [];
    private detectionTab: { teardown: () => Promise<void> } | null = null;

    constructor(private context: BrowserContext) {}

    async start(): Promise<void> {
        // Native wiring: just collect Worker handles by URL so we can hook
        // console when the detection tab tells us the SW is live. Also handle
        // console messages for SWs we've already created observed-sw for.
        this.context.on('serviceworker', (worker: Worker) => {
            const url = worker.url();
            this.workerByUrl.set(url, worker);
            worker.on('console', (msg: ConsoleMessage) => {
                const sw = this.swByUrl.get(url);
                if (sw && !sw.closed) {
                    sw.emitConsole({ text: () => msg.text(), type: () => msg.type() });
                }
            });
        });

        // Lifecycle: spec-based detection tab.
        this.detectionTab = await installSwDetectionTab({
            context: this.context,
            onCreated: (url) => this._admit(url),
            onRedundant: (url) => this._dismiss(url),
        });
    }

    private _admit(url: string): void {
        if (this.swByUrl.has(url)) return;
        const sw = new ObservedSwImpl(url);
        this.swByUrl.set(url, sw);
        for (const cb of this.swListeners) cb(sw);
    }

    private _dismiss(url: string): void {
        this.swByUrl.get(url)?.emitClose();
    }

    on(event: 'serviceworker', listener: (sw: ObservedServiceWorker) => void): void {
        this.swListeners.push(listener);
        for (const sw of this.swByUrl.values()) listener(sw); // replay
    }

    serviceWorkers(): ObservedServiceWorker[] {
        return [...this.swByUrl.values()];
    }

    async stop(): Promise<void> {
        if (this.detectionTab) {
            await this.detectionTab.teardown();
            this.detectionTab = null;
        }
    }
}

/* ========================== Firefox RDP client ========================== */
/*
 * Minimal Mozilla RDP wire client. Just enough protocol for our SW console
 * story: connect, request/response FIFO per actor, unsolicited events as
 * EventEmitter. Throws on malformed frames (so a Firefox roll that changes
 * encoding is loud).
 */

export type RdpPacket = { from?: string; type?: string; error?: string; message?: string } & Record<
    string,
    unknown
>;

export class FirefoxRdpClient extends EventEmitter {
    private static readonly UNSOLICITED = new Set([
        'consoleAPICall',
        'pageError',
        'workerListChanged',
        'processListChanged',
        'tabListChanged',
        'serviceWorkerRegistrationListChanged',
        'registration-changed',
        'push-subscription-modified',
        'documentEvent',
        'frameUpdate',
        'networkEvent',
        'newSource',
        'resource-available-form',
        'resource-updated-form',
        'resource-destroyed-form',
    ]);

    private readonly socket: net.Socket;
    private buffer = Buffer.alloc(0);
    private readonly queues = new Map<string, Array<(p: RdpPacket) => void>>();
    private readonly readyPromise: Promise<void>;
    private greetingReceived = false;
    private closed = false;

    constructor(socketPath: string) {
        super();
        this.socket = net.createConnection(socketPath);
        this.socket.on('data', (chunk) => this._onData(chunk));
        this.socket.on('error', (e) => this.emit('socket-error', e));
        this.socket.on('close', () => {
            this.closed = true;
            this.emit('socket-close');
        });
        this.readyPromise = new Promise<void>((resolve, reject) => {
            this.socket.once('connect', () => resolve());
            this.socket.once('error', reject);
        });
    }

    async waitConnected(): Promise<void> {
        await this.readyPromise;
    }

    async waitGreeting(timeoutMs = 3_000): Promise<void> {
        if (this.greetingReceived) return;
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(
                () => reject(new Error('FirefoxRdpClient: timed out waiting for root greeting')),
                timeoutMs
            );
            this.once('greeting', () => {
                clearTimeout(t);
                resolve();
            });
        });
    }

    async request(
        to: string,
        payload: Record<string, unknown>,
        timeoutMs = 20_000
    ): Promise<RdpPacket> {
        if (this.closed) throw new Error(`FirefoxRdpClient: socket closed; cannot send to ${to}`);
        return new Promise<RdpPacket>((resolve, reject) => {
            const timer = setTimeout(() => {
                const q = this.queues.get(to);
                if (q) {
                    const i = q.indexOf(handler);
                    if (i >= 0) q.splice(i, 1);
                }
                reject(
                    new Error(
                        `FirefoxRdpClient.request timeout: to=${to} type=${String(payload.type)} after ${timeoutMs}ms`
                    )
                );
            }, timeoutMs);
            const handler = (p: RdpPacket) => {
                clearTimeout(timer);
                if (p.error) {
                    reject(
                        new Error(
                            `RDP error (${String(p.error)}) from ${to} for type=${String(payload.type)}: ${String(p.message ?? '')}`
                        )
                    );
                } else {
                    resolve(p);
                }
            };
            const q = this.queues.get(to) ?? [];
            q.push(handler);
            this.queues.set(to, q);
            const body = JSON.stringify({ to, ...payload });
            this.socket.write(`${Buffer.byteLength(body, 'utf8')}:${body}`);
        });
    }

    /**
     * Like request(), but returns the raw packet even on `error`, and still
     * rejects on timeout or socket close. Used by capability regression tests
     * that need to assert the shape of a known error (e.g. unrecognizedPacketType
     * from root.watchWorkers, TypeError from tabDescriptor watchTargets).
     */
    async requestRaw(
        to: string,
        payload: Record<string, unknown>,
        timeoutMs = 20_000
    ): Promise<RdpPacket> {
        if (this.closed) throw new Error(`FirefoxRdpClient: socket closed; cannot send to ${to}`);
        return new Promise<RdpPacket>((resolve, reject) => {
            const timer = setTimeout(() => {
                const q = this.queues.get(to);
                if (q) {
                    const i = q.indexOf(handler);
                    if (i >= 0) q.splice(i, 1);
                }
                reject(
                    new Error(
                        `FirefoxRdpClient.requestRaw timeout: to=${to} type=${String(payload.type)} after ${timeoutMs}ms`
                    )
                );
            }, timeoutMs);
            const handler = (p: RdpPacket) => {
                clearTimeout(timer);
                resolve(p);
            };
            const q = this.queues.get(to) ?? [];
            q.push(handler);
            this.queues.set(to, q);
            const body = JSON.stringify({ to, ...payload });
            this.socket.write(`${Buffer.byteLength(body, 'utf8')}:${body}`);
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.socket.destroy();
    }

    private _onData(chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (true) {
            const colon = this.buffer.indexOf(0x3a);
            if (colon < 0) break;
            const lenStr = this.buffer.subarray(0, colon).toString('ascii');
            const len = Number.parseInt(lenStr, 10);
            if (!Number.isFinite(len)) {
                throw new Error(
                    `FirefoxRdpClient: malformed length prefix "${lenStr}" in RDP stream`
                );
            }
            if (this.buffer.length - colon - 1 < len) break;
            const body = this.buffer.subarray(colon + 1, colon + 1 + len).toString('utf8');
            this.buffer = this.buffer.subarray(colon + 1 + len);
            let p: RdpPacket;
            try {
                p = JSON.parse(body) as RdpPacket;
            } catch {
                throw new Error(
                    `FirefoxRdpClient: malformed JSON RDP packet: ${body.slice(0, 200)}`
                );
            }
            this._route(p);
        }
    }

    private _route(p: RdpPacket): void {
        const from = p.from;
        if (!from) return;
        if (!this.greetingReceived && from === 'root' && 'applicationType' in p) {
            this.greetingReceived = true;
            this.emit('greeting', p);
            return;
        }
        const t = String(p.type ?? '');
        const isUnsolicited = FirefoxRdpClient.UNSOLICITED.has(t);
        if (!isUnsolicited) {
            const q = this.queues.get(from);
            if (q && q.length > 0) {
                const handler = q.shift();
                if (handler) {
                    handler(p);
                    return;
                }
            }
        }
        this.emit('packet', p);
        if (t) this.emit(`type:${t}`, p);
        if (from) this.emit(`from:${from}`, p);
    }
}

/* ======================= Firefox RDP console ======================= */
/*
 * Just the "capture SW console.log" piece. No lifecycle tracking — that's the
 * detection tab's job. We expose attachForUrl(url, listener) and
 * detachForUrl(url), and route consoleAPICall/pageError events through to
 * the right listener by consoleActor identity.
 */

class FirefoxRdpConsole {
    private readonly rdp: FirefoxRdpClient;
    private readonly attached = new Map<
        string,
        { consoleActor: string; listener: (msg: SwConsoleMessage) => void }
    >();
    private readonly processTargets = new Set<string>();
    private stopped = false;

    constructor(socketPath: string) {
        this.rdp = new FirefoxRdpClient(socketPath);
    }

    async start(): Promise<void> {
        await this.rdp.waitConnected();
        await this.rdp.waitGreeting();
        this.rdp.on('type:consoleAPICall', (p: RdpPacket) => this._onConsoleAPICall(p));
        this.rdp.on('type:pageError', (p: RdpPacket) => this._onPageError(p));
        this.rdp.on('type:processListChanged', () => {
            this._discoverProcesses().catch(() => {
                /* best-effort */
            });
        });
        this.rdp.on('socket-close', () => {
            this.stopped = true;
        });
        await this._discoverProcesses();
    }

    /**
     * Find the workerDescriptor whose url === `url`, grab its consoleActor,
     * startListeners. Short retry because the detection tab may see the SW
     * via spec APIs slightly before the content-process target reports it
     * in listWorkers. Idempotent: calling twice for the same URL is a no-op.
     */
    async attachForUrl(url: string, listener: (msg: SwConsoleMessage) => void): Promise<void> {
        if (this.stopped || this.attached.has(url)) return;
        const workerActor = await this._findWorkerByUrl(url, 20);
        if (!workerActor) return; // SW gone before we could attach; drop silently
        if (this.stopped) return;
        const tgt = await this.rdp.request(workerActor, { type: 'getTarget' }).catch(() => null);
        if (!tgt) return;
        const consoleActor = this._extractConsoleActor(tgt);
        if (!consoleActor) return;
        if (this.stopped) return;
        this.attached.set(url, { consoleActor, listener });
        try {
            // 20s timeout — under full-suite contention, Firefox can take
            // >5s to respond to startListeners on a SW whose main thread is
            // busy running install/activate handlers. The default 5s races
            // and silently drops SW console messages, cascading into
            // sw-destination-safety / sw-child-fetch failures.
            await this.rdp.request(
                consoleActor,
                {
                    type: 'startListeners',
                    listeners: ['ConsoleAPI', 'PageError'],
                },
                20_000
            );
            // Trap 1: stop() may have been called while startListeners was in
            // flight. Release the hold we just placed so this SW's thread
            // doesn't pin alive into the next test. Drop the attached entry
            // so stop() doesn't double-detach.
            if (this.stopped) {
                this.attached.delete(url);
                await this.rdp
                    .request(
                        consoleActor,
                        { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
                        500
                    )
                    .catch(() => undefined);
                return;
            }
            // Drain buffered install-tick messages — FIRE AND FORGET.
            //
            // Firefox's worker RDP can hang getCachedMessages indefinitely
            // if the worker transitions to 'redundant' mid-call: no
            // response, no error, just silence on the socket. Awaiting
            // would deadlock _admit (and the test's waitForServiceWorkers).
            //
            // Instead we send the request, let the response callback
            // deliver cached messages if/when the reply arrives, and
            // return immediately. When cached messages do land after
            // swListeners have fired, ObservedSwImpl._pendingConsole
            // catches any that arrive before the fixture's console
            // listener subscribes; otherwise they deliver directly.
            //
            // The 1s timeout is just so the queued handler is cleaned up
            // rather than lingering forever when the worker died. We
            // never see the timeout error in-band.
            void this.rdp
                .request(
                    consoleActor,
                    { type: 'getCachedMessages', messageTypes: ['ConsoleAPI', 'PageError'] },
                    1_000
                )
                .then((cached) => {
                    if (this.stopped) return;
                    const messages =
                        (cached.messages as Array<Record<string, unknown>> | undefined) ?? [];
                    for (const m of messages) listener(shapeMessage(m as RdpPacket));
                })
                .catch(() => undefined);
        } catch (e) {
            // If startListeners failed we have a stale map entry; clean up.
            this.attached.delete(url);
            console.warn(
                '[sw-detection:firefox] startListeners failed; SW console will not arrive for',
                { url, error: String((e as Error)?.message ?? e) }
            );
        }
    }

    async detachForUrl(url: string): Promise<void> {
        const entry = this.attached.get(url);
        if (!entry) return;
        this.attached.delete(url);
        await this.rdp
            .request(entry.consoleActor, {
                type: 'stopListeners',
                listeners: ['ConsoleAPI', 'PageError'],
            })
            .catch(() => {
                /* actor may already be gone */
            });
    }

    async stop(): Promise<void> {
        if (this.stopped) {
            this.rdp.close();
            return;
        }
        this.stopped = true;
        // Release debugger hold on every attached worker. Without this,
        // Firefox keeps SWs alive under debugger protection and the next
        // test's observer sees stale state.
        for (const [url] of this.attached) {
            await this.detachForUrl(url);
        }
        this.rdp.close();
    }

    private async _discoverProcesses(): Promise<void> {
        const lp = await this.rdp.request('root', { type: 'listProcesses' }).catch(() => null);
        if (!lp) return;
        const procs = (lp.processes as Array<{ actor: string; id: number }> | undefined) ?? [];
        for (const p of procs) {
            try {
                const tgt = await this.rdp.request(p.actor, { type: 'getTarget' });
                const tactor = this._extractProcessTargetActor(tgt);
                if (tactor && !this.processTargets.has(tactor)) {
                    this.processTargets.add(tactor);
                    // listWorkers once to arm per-process workerListChanged
                    // (not strictly required for console, but cheap).
                    await this.rdp.request(tactor, { type: 'listWorkers' }).catch(() => ({}));
                }
            } catch {
                /* process may be gone */
            }
        }
    }

    private async _findWorkerByUrl(url: string, attempts: number): Promise<string | null> {
        for (let i = 0; i < attempts; i++) {
            await this._discoverProcesses();
            for (const ptarget of this.processTargets) {
                const lw = await this.rdp
                    .request(ptarget, { type: 'listWorkers' })
                    .catch(() => null);
                if (!lw) continue;
                const workers =
                    (lw.workers as
                        | Array<{ actor: string; url: string; type?: number }>
                        | undefined) ?? [];
                for (const w of workers) {
                    if (w.type === 2 && w.url === url) return w.actor;
                }
            }
            if (i < attempts - 1) await new Promise((r) => setTimeout(r, 50));
        }
        return null;
    }

    private _extractProcessTargetActor(getTargetResp: RdpPacket): string | undefined {
        const nested = (getTargetResp.process as { actor?: string } | undefined)?.actor;
        return nested ?? (getTargetResp.actor as string | undefined);
    }

    private _extractConsoleActor(workerTargetResp: RdpPacket): string | undefined {
        const top = workerTargetResp.consoleActor as string | undefined;
        const nested = (workerTargetResp.target as { consoleActor?: string } | undefined)
            ?.consoleActor;
        return top ?? nested;
    }

    private _onConsoleAPICall(p: RdpPacket): void {
        const from = String(p.from ?? '');
        for (const [, entry] of this.attached) {
            if (entry.consoleActor === from) {
                const message =
                    (p.message as { level?: string; arguments?: unknown[] } | undefined) ?? {};
                const level = String(message.level ?? 'log');
                const args = message.arguments ?? [];
                const text = args
                    .map((a) => (typeof a === 'string' ? a : safeStringify(a)))
                    .join(' ');
                entry.listener({ text: () => text, type: () => level });
                return;
            }
        }
    }

    private _onPageError(p: RdpPacket): void {
        const from = String(p.from ?? '');
        for (const [, entry] of this.attached) {
            if (entry.consoleActor === from) {
                const pe = (p.pageError as { errorMessage?: string } | undefined) ?? {};
                entry.listener({ text: () => String(pe.errorMessage ?? ''), type: () => 'error' });
                return;
            }
        }
    }
}

function safeStringify(x: unknown): string {
    try {
        return JSON.stringify(x);
    } catch {
        return String(x);
    }
}

/* ======================= Firefox observer ======================= */
/*
 * Lifecycle: detection tab (spec).
 * Console:   RDP, attached per-URL on each create.
 */

class FirefoxSwObserver implements SwObserver {
    private readonly swByUrl = new Map<string, ObservedSwImpl>();
    private readonly swListeners: ((sw: ObservedServiceWorker) => void)[] = [];
    private readonly rdpConsole: FirefoxRdpConsole;
    private detectionTab: { teardown: () => Promise<void> } | null = null;

    constructor(
        private context: BrowserContext,
        socketPath: string
    ) {
        this.rdpConsole = new FirefoxRdpConsole(socketPath);
    }

    async start(): Promise<void> {
        // Open the RDP console side first so attachForUrl works the moment
        // the detection tab starts firing create events.
        await this.rdpConsole.start();
        this.detectionTab = await installSwDetectionTab({
            context: this.context,
            onCreated: (url) => this._admit(url),
            onRedundant: (url) => this._dismiss(url),
        });
    }

    private async _admit(url: string): Promise<void> {
        if (this.swByUrl.has(url)) return;
        const sw = new ObservedSwImpl(url);
        this.swByUrl.set(url, sw);
        // CRITICAL: attach RDP console BEFORE firing 'serviceworker' upstream.
        // Tests await waitForServiceWorkers(n) → every callback in swListeners
        // runs → only then does the test continue to trigger SW activity
        // (page.reload / page.goto). By blocking 'serviceworker' emission
        // until startListeners has returned, every downstream SW console.log
        // is guaranteed to be captured. Without this await we race — the
        // Fission walk + startListeners take ~50–200ms and SW fetch handlers
        // can log before we're subscribed.
        try {
            await this.rdpConsole.attachForUrl(url, (msg) => {
                if (!sw.closed) sw.emitConsole(msg);
            });
        } catch (e) {
            // Attach failure (SW gone, actor churn, Firefox hiccup) shouldn't
            // starve the test — still fire 'serviceworker' so lifecycle waits
            // progress. Console for this SW will be unobserved; we log so a
            // reader of a flake report can correlate.
            console.warn(
                '[sw-detection:firefox] attachForUrl failed; SW console will be unobserved for this worker.',
                {
                    url,
                    error: String((e as Error)?.message ?? e),
                }
            );
        }
        for (const cb of this.swListeners) cb(sw);
    }

    private _dismiss(url: string): void {
        const sw = this.swByUrl.get(url);
        if (sw) sw.emitClose();
        void this.rdpConsole.detachForUrl(url);
    }

    on(event: 'serviceworker', listener: (sw: ObservedServiceWorker) => void): void {
        this.swListeners.push(listener);
        for (const sw of this.swByUrl.values()) listener(sw); // replay
    }

    serviceWorkers(): ObservedServiceWorker[] {
        return [...this.swByUrl.values()];
    }

    async stop(): Promise<void> {
        if (this.detectionTab) {
            await this.detectionTab.teardown();
            this.detectionTab = null;
        }
        await this.rdpConsole.stop();
    }
}

/* ===================== Firefox pure-RDP observer ===================== */
/*
 * Firefox SW observer that uses NO detection tab. All signals flow over the
 * DevTools Remote Debugging Protocol:
 *
 *   Lifecycle (thread wake / idle):
 *     root.getProcess(0) → processDescriptor
 *     processDescriptor.getWatcher → watcher (ALL sessionContext)
 *     watcher.watchTargets('service_worker')
 *       → target-available-form  (SW thread woke)
 *       → target-destroyed-form  (SW thread idled — NOT necessarily retired)
 *
 *   Lifecycle (install / retire):
 *     root.listServiceWorkerRegistrations                 (seeds + auto-subscribes)
 *       → serviceWorkerRegistrationListChanged event      (re-list + reconcile)
 *     Permanent retirement (spec 'redundant' state) is the authoritative
 *     source for firing ObservedServiceWorker.close.
 *
 *   Console / errors:
 *     consoleActor.startListeners(['ConsoleAPI','PageError'])  → live stream
 *     consoleActor.getCachedMessages(...)                      → pre-subscription drain
 *       → consoleAPICall, pageError events, routed via actorToUuid
 *
 * Why not watchResources(['console-message']): accepted at the protocol
 * level on Firefox 150 but WorkerTargetActor isn't migrated to the Watcher
 * resource pipeline for SWs — the subscription is inert for service_worker
 * targets. Legacy per-consoleActor path is the only one that actually
 * delivers. See _probe-rdp-raw history and the comment block above
 * _onTargetAvailable.
 *
 * Identity model:
 *   target.id         — UUID per SW VERSION (install..redundant).
 *   target.actor      — ephemeral per thread-activation; recycled across wakes.
 *   target.consoleActor — ditto; fresh on every wake.
 *   reg.activeWorker.id / waitingWorker.id / installingWorker.id — SAME UUID
 *     namespace as target.id; this is the cross-reference that turns an
 *     ephemeral target form into a stable SW record.
 *
 * Scope: processDescriptor.getWatcher runs ALL-context (sees every SW in
 * the Firefox instance). One Firefox per Playwright worker + a localhost
 * URL-prefix filter keeps this honest.
 */

type SwState = 'installing' | 'waiting' | 'active' | 'redundant' | 'unknown';

interface PureRdpSwEntry {
    id: string;
    scope: string;
    url: string;
    state: SwState;
    currentActor: string | null;
    consoleActor: string | null;
    impl: ObservedSwImpl;
    // Live events arriving during the startListeners→getCachedMessages
    // roundtrip are buffered here so cached messages (which are older) are
    // emitted first and chronological order is preserved.
    pending: SwConsoleMessage[];
    drained: boolean;
}

const PURE_RDP_URL_PREFIX = 'http://localhost:';

class FirefoxPureRdpObserver implements SwObserver {
    private readonly workersByUuid = new Map<string, PureRdpSwEntry>();
    // Union index: both target.actor and target.consoleActor paths map to the
    // uuid, so either a resources-available-array (from target.actor) or a
    // consoleAPICall/pageError (from consoleActor) routes with a single hop.
    private readonly actorToUuid = new Map<string, string>();
    private readonly swListeners: ((sw: ObservedServiceWorker) => void)[] = [];
    private readonly rdp: FirefoxRdpClient;
    private watcherActor: string | null = null;
    // In-flight reconcile deduplication. When target-destroyed-form and
    // serviceWorkerRegistrationListChanged fire near-simultaneously (common
    // during SW-capture handoffs) multiple callers would otherwise fire
    // back-to-back listServiceWorkerRegistrations RPCs that all reconcile
    // the same state. Share the in-flight promise; if any new reconcile
    // request arrives while one is running, flag a follow-up so the next
    // iteration sees fresh state after the first RPC returns.
    private reconcileInFlight: Promise<void> | null = null;
    private reconcilePending = false;
    // Set by stop(). Checked in _onTargetAvailable both before sending
    // startListeners and immediately after it resolves, so an in-flight
    // attach racing stop() doesn't leave a listener hooked on an orphan
    // consoleActor that would pin the worker thread into the next test.
    private stopped = false;

    constructor(_context: BrowserContext, socketPath: string) {
        this.rdp = new FirefoxRdpClient(socketPath);
    }

    async start(): Promise<void> {
        await this.rdp.waitConnected();
        await this.rdp.waitGreeting();

        // Attach ALL listeners BEFORE any watchTargets/listRegistrations call.
        // watchTargets immediately emits target-available-form for any already-
        // running SWs before its own ack resolves — a late listener misses them.
        this.rdp.on('type:target-available-form', (p) => void this._onTargetAvailable(p));
        this.rdp.on('type:target-destroyed-form', (p) => this._onTargetDestroyed(p));
        this.rdp.on('type:consoleAPICall', (p) => this._onConsolePacket(p));
        this.rdp.on('type:pageError', (p) => this._onConsolePacket(p));
        this.rdp.on('type:serviceWorkerRegistrationListChanged', () => {
            void this._reconcileFromReg();
        });

        const procResp = await this.rdp.request('root', { type: 'getProcess', id: 0 }, 20_000);
        const procActor = (procResp.processDescriptor as { actor: string } | undefined)?.actor;
        if (!procActor) {
            throw new Error(
                'FirefoxPureRdpObserver: root.getProcess(0) returned no processDescriptor'
            );
        }
        const watcherResp = await this.rdp.request(procActor, { type: 'getWatcher' }, 20_000);
        const watcherActor = watcherResp.actor as string | undefined;
        if (!watcherActor) {
            throw new Error(
                'FirefoxPureRdpObserver: processDescriptor.getWatcher returned no actor'
            );
        }
        this.watcherActor = watcherActor;

        await this.rdp.request(
            watcherActor,
            { type: 'watchTargets', targetType: 'service_worker' },
            40_000
        );

        // Seed registration state AND auto-subscribe to future changes. The
        // initial response feeds reconcile too — not just subsequent events —
        // so pre-existing SWs get their scope/state filled immediately.
        await this._reconcileFromReg();
    }

    private async _onTargetAvailable(p: RdpPacket): Promise<void> {
        if (this.stopped) return;
        const t = (p as { target?: Record<string, unknown> }).target;
        if (!t || t.targetType !== 'service_worker') return;
        const actor = typeof t.actor === 'string' ? t.actor : '';
        const consoleActor = typeof t.consoleActor === 'string' ? t.consoleActor : '';
        const uuid = typeof t.id === 'string' ? t.id : '';
        const url = typeof t.url === 'string' ? t.url : '';
        // A service_worker target MUST carry all four fields on Firefox 150
        // (see firefox-rdp-capability.spec.ts). If any is missing, Firefox's
        // wire format for target-available-form has changed under us — warn
        // loudly so a future roll produces a clear signal instead of silently
        // dropping SWs. We don't throw because other SWs in the same run may
        // still have well-formed packets and should be observed.
        if (!actor || !consoleActor || !uuid || !url) {
            console.warn(
                '[sw-detection:firefox/pure-rdp] service_worker target-available-form missing required field(s); ' +
                    'the capability spec needs updating against the current Firefox.',
                {
                    hasActor: !!actor,
                    hasConsoleActor: !!consoleActor,
                    hasId: !!uuid,
                    hasUrl: !!url,
                    rawTarget: t,
                }
            );
            return;
        }
        if (!url.startsWith(PURE_RDP_URL_PREFIX)) return;

        this.actorToUuid.set(actor, uuid);
        this.actorToUuid.set(consoleActor, uuid);

        let entry = this.workersByUuid.get(uuid);
        const brandNew = !entry;
        if (!entry) {
            const impl = new ObservedSwImpl(url);
            entry = {
                id: uuid,
                scope: '',
                url,
                state: 'unknown',
                currentActor: actor,
                consoleActor,
                impl,
                pending: [],
                drained: false,
            };
            this.workersByUuid.set(uuid, entry);
        } else {
            entry.currentActor = actor;
            entry.consoleActor = consoleActor;
            entry.url = url;
            entry.pending = [];
            entry.drained = false;
        }

        if (brandNew) for (const cb of this.swListeners) cb(entry.impl);

        // Live events arriving during the roundtrip are buffered by
        // _onConsolePacket (checks entry.drained). Emit cached first (they're
        // older), then flush buffered live events, then flip the flag.
        // Short-lived SWs can idle mid-roundtrip → noSuchActor; swallow it.
        try {
            if (this.stopped) return;
            await this.rdp.request(
                consoleActor,
                { type: 'startListeners', listeners: ['ConsoleAPI', 'PageError'] },
                5_000
            );
            // Trap 1: stop() may have been called while startListeners was in
            // flight. Release the hold we just placed and bail — otherwise this
            // consoleActor pins its SW thread alive past test teardown.
            if (this.stopped) {
                await this.rdp
                    .request(
                        consoleActor,
                        { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
                        500
                    )
                    .catch(() => undefined);
                return;
            }
            // Drain buffered install-tick messages — FIRE AND FORGET.
            // Firefox's worker RDP can hang getCachedMessages indefinitely
            // if the worker transitions to 'redundant' mid-call (no response,
            // no error — just silence on the socket). Awaiting would deadlock
            // _onTargetAvailable. Fire the request, let the callback push
            // cached messages when/if it returns, and move on.
            void this.rdp
                .request(
                    consoleActor,
                    { type: 'getCachedMessages', messageTypes: ['ConsoleAPI', 'PageError'] },
                    1_000
                )
                .then((cached) => {
                    if (this.stopped || entry.impl.closed) return;
                    const messages =
                        (cached.messages as Array<Record<string, unknown>> | undefined) ?? [];
                    for (const m of messages) entry.impl.emitConsole(shapeMessage(m as RdpPacket));
                })
                .catch(() => undefined);
        } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            if (!/noSuchActor/.test(msg)) {
                console.warn('[sw-detection:firefox/pure-rdp] startListeners failed', {
                    url,
                    uuid,
                    error: msg,
                });
            }
        } finally {
            if (entry) {
                for (const m of entry.pending) entry.impl.emitConsole(m);
                entry.pending = [];
                entry.drained = true;
            }
        }
    }

    private _onTargetDestroyed(p: RdpPacket): void {
        const t = (p as { target?: Record<string, unknown> }).target;
        if (!t || t.targetType !== 'service_worker') return;
        const actor = typeof t.actor === 'string' ? t.actor : '';
        if (!actor) return;
        const uuid = this.actorToUuid.get(actor);
        this.actorToUuid.delete(actor);
        if (!uuid) return;
        const entry = this.workersByUuid.get(uuid);
        if (!entry) return;
        if (entry.consoleActor) this.actorToUuid.delete(entry.consoleActor);
        entry.currentActor = null;
        entry.consoleActor = null;
        if (entry.state === 'redundant') {
            // Already known-retired via reconcile. Close immediately.
            entry.impl.emitClose();
            this.workersByUuid.delete(uuid);
            return;
        }
        // Firefox does NOT emit serviceWorkerRegistrationListChanged for every
        // SW transition (confirmed empirically — 3 target-available-form vs
        // 2 change events in a sw-capture handoff). So we re-list on every
        // destroy whose redundancy is still unknown. The reconcile either
        // confirms retirement (→ close immediately because currentActor is
        // null) or leaves the entry alive (SW just idled; will wake later).
        void this._reconcileFromReg();
    }

    private _onConsolePacket(p: RdpPacket): void {
        const uuid = this.actorToUuid.get(String(p.from ?? ''));
        if (!uuid) return; // tab-forwarded [Service Worker] mirror logs land here — ignored
        const entry = this.workersByUuid.get(uuid);
        if (!entry || entry.impl.closed) return;
        const msg = shapeMessage(p);
        if (!entry.drained) entry.pending.push(msg);
        else entry.impl.emitConsole(msg);
    }

    /**
     * Pulls the current registration list from root and reconciles it against
     * workersByUuid. Fires close for any uuid that's been retired.
     *
     * Called at start() to seed state, whenever Firefox emits
     * serviceWorkerRegistrationListChanged, AND defensively on every
     * target-destroyed-form (because Firefox doesn't always emit the change
     * event — install-failed or immediately-superseded workers are torn down
     * silently from root's perspective).
     *
     * Coalesced: concurrent callers share a single in-flight RPC. If any
     * caller arrives while one is running, we mark reconcilePending and loop
     * one more iteration so the follow-up sees fresh state.
     */
    private _reconcileFromReg(): Promise<void> {
        if (this.reconcileInFlight) {
            this.reconcilePending = true;
            return this.reconcileInFlight;
        }
        this.reconcileInFlight = (async () => {
            try {
                do {
                    this.reconcilePending = false;
                    await this._reconcileOnce();
                } while (this.reconcilePending);
            } finally {
                this.reconcileInFlight = null;
            }
        })();
        return this.reconcileInFlight;
    }

    private async _reconcileOnce(): Promise<void> {
        let resp: RdpPacket;
        try {
            resp = await this.rdp.request('root', { type: 'listServiceWorkerRegistrations' }, 5000);
        } catch {
            return;
        }
        const regs =
            (resp.registrations as
                | Array<{
                      scope?: string;
                      url?: string;
                      activeWorker?: { id?: string } | null;
                      waitingWorker?: { id?: string } | null;
                      installingWorker?: { id?: string } | null;
                  }>
                | undefined) ?? [];

        const liveUuids = new Set<string>();
        for (const r of regs) {
            const scope = String(r.scope ?? '');
            const slots: Array<[SwState, { id?: string } | null | undefined]> = [
                ['installing', r.installingWorker],
                ['waiting', r.waitingWorker],
                ['active', r.activeWorker],
            ];
            for (const [state, slot] of slots) {
                const uuid = typeof slot?.id === 'string' ? slot.id : '';
                if (!uuid) continue;
                liveUuids.add(uuid);
                const entry = this.workersByUuid.get(uuid);
                if (entry) {
                    entry.scope = scope;
                    entry.state = state;
                }
                // If no target-available-form has arrived yet (rare — usually
                // target-available fires first), skip: the entry will be
                // created & populated when that event arrives.
            }
        }

        for (const [uuid, entry] of this.workersByUuid) {
            if (liveUuids.has(uuid)) continue;
            if (entry.currentActor) {
                // Registration says retired, but thread still running. Mark
                // redundant so _onTargetDestroyed completes the deletion, and
                // release the console listener hold now (trap 3): keeping
                // startListeners active on a known-retired SW pins it alive
                // in Gecko until test stop(), bleeding worker state into the
                // next test.
                entry.state = 'redundant';
                if (entry.consoleActor) {
                    const consoleActor = entry.consoleActor;
                    void this.rdp
                        .request(
                            consoleActor,
                            { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
                            500
                        )
                        .catch(() => undefined);
                }
            } else {
                // Registration says retired AND thread is already gone →
                // confirmed redundant. Fire close + delete. This path also
                // handles the defensive-reconcile case from _onTargetDestroyed
                // (which clears currentActor before calling reconcile).
                entry.impl.emitClose();
                this.workersByUuid.delete(uuid);
            }
        }
    }

    on(event: 'serviceworker', listener: (sw: ObservedServiceWorker) => void): void {
        this.swListeners.push(listener);
        for (const entry of this.workersByUuid.values()) listener(entry.impl); // replay
    }

    serviceWorkers(): ObservedServiceWorker[] {
        return [...this.workersByUuid.values()].map((e) => e.impl);
    }

    /**
     * Deterministic teardown. Just closing the socket eventually sweeps the
     * RDP actor pool, but Gecko's WorkerDebugger listener detach happens on a
     * later tick — long enough for the next test to see pinned SWs. We
     * explicitly:
     *   1. stopListeners on every live consoleActor (releases ConsoleAPI/
     *      PageError hold → WebConsoleActor subscription drops to zero).
     *   2. unwatchTargets('service_worker') on the watcher (destroys any
     *      remaining WorkerTargetActors → WorkerDebugger listener dropped).
     *   3. close the Unix socket (final actor-pool sweep).
     * Short per-packet timeout so an SW that already exited (noSuchActor)
     * never stalls cleanup.
     */
    async stop(): Promise<void> {
        if (this.stopped) return;
        this.stopped = true;

        const teardowns: Promise<unknown>[] = [];
        for (const entry of this.workersByUuid.values()) {
            if (!entry.consoleActor) continue;
            teardowns.push(
                this.rdp
                    .request(
                        entry.consoleActor,
                        { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
                        500
                    )
                    .catch(() => undefined)
            );
        }
        await Promise.allSettled(teardowns);

        if (this.watcherActor) {
            await this.rdp
                .request(
                    this.watcherActor,
                    { type: 'unwatchTargets', targetType: 'service_worker' },
                    500
                )
                .catch(() => undefined);
        }

        this.rdp.close();
    }
}

/* -- shared message shaping (consoleAPICall / pageError / cached entries) -- */

function shapeMessage(p: RdpPacket): SwConsoleMessage {
    const t = String(p.type ?? '');
    if (t === 'consoleAPICall') {
        const m = (p as { message?: { arguments?: unknown[]; level?: string } }).message ?? {};
        const level = String(m.level ?? 'log');
        const text = (m.arguments ?? []).map(gripToString).join(' ');
        return { text: () => text, type: () => level };
    }
    if (t === 'pageError') {
        const pe = (p as { pageError?: { errorMessage?: string } }).pageError ?? {};
        return { text: () => String(pe.errorMessage ?? ''), type: () => 'error' };
    }
    // getCachedMessages array items discriminate via _type.
    const tagged = p as { _type?: string };
    if (tagged._type === 'ConsoleAPI')
        return shapeMessage({ ...p, type: 'consoleAPICall' } as RdpPacket);
    if (tagged._type === 'PageError') return shapeMessage({ ...p, type: 'pageError' } as RdpPacket);
    return { text: () => '', type: () => 'log' };
}

function gripToString(arg: unknown): string {
    if (typeof arg === 'string') return arg;
    if (arg === null || typeof arg !== 'object') return String(arg);
    const g = arg as { type?: string; initial?: string; preview?: unknown };
    switch (g.type) {
        case 'longString':
            return typeof g.initial === 'string' ? g.initial : '';
        case 'null':
            return 'null';
        case 'undefined':
            return 'undefined';
        case 'NaN':
            return 'NaN';
        case 'Infinity':
            return 'Infinity';
        case '-Infinity':
            return '-Infinity';
        case '-0':
            return '-0';
        case 'object':
            return safeStringify(g.preview ?? arg);
        default:
            return safeStringify(arg);
    }
}

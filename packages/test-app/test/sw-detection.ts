// Cross-browser service-worker observer.
//
// Public entry: `createServiceWorkersTracker({ browserName, workerIndex })`.
// Each tracker hands out per-test `SwObserver` views:
//   on('serviceworker'), sendHardReload, serviceWorkers(), stop()
//   sw.on('console' | 'close'), sw.waitForClose()
//
// Chromium: Playwright's native `context.on('serviceworker')` + Worker events.
// Firefox:  Mozilla RDP over Unix socket; one shared connection per Playwright
//           worker, views filter the shared SW registry by test ownership.
//
// Tested against Playwright 1.60, Firefox 150.0.2.

import type { BrowserContext, ConsoleMessage, Page, TestInfo, Worker } from '@playwright/test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/** Module-level debug log, gated behind FIREFOX_RDP_DEBUG. pid prefix
 * distinguishes Playwright workers under parallel runs. performance.now()
 * timestamps let us correlate async orderings across log lines. */
function debugLog(...args: unknown[]): void {
    if (!process.env.FIREFOX_RDP_DEBUG) return;
    console.log(
        `[DEBUG][sw-detection pid=${process.pid} t=${performance.now().toFixed(1)}]`,
        ...args,
    );
}

/** Fan-out helper: await every promise to settlement (so one rejection doesn't
 * abandon the others past the call), then `console.warn` each rejection with
 * `label` so failures stay visible instead of being lost to Node's unhandled-rejection noise.
 * Use whenever we batch best-effort RDP ops. */
async function allSettledOrLog(promises: Promise<unknown>[], label: string): Promise<void> {
    const results = await Promise.allSettled(promises);
    for (const r of results) {
        if (r.status === 'rejected') {
            console.warn(label, r.reason);
            console.log(label, r.reason);
        }
    }
}

export interface SwConsoleMessage {
    text(): string;

    type(): string;

    // Firefox only
    rdpPacket?: RdpPacket | undefined;
}

export interface ObservedServiceWorker {
    url(): string;

    /** Lifecycle state. 'closed' is our terminal state, not a spec state —
     * reached when the SW is fully gone (registration + thread). */
    readonly state: SwState;
    readonly isClosed: boolean; // convenience: state === 'closed'

    on(event: 'console', listener: (msg: SwConsoleMessage) => void): void;

    on(event: 'close', listener: () => void): void;

    waitForClose(timeoutMs?: number): Promise<void>;
}

/** Worker-scoped owner of per-browser shared SW state. One tracker per
 * `browser.launch` → `browser.close`; hands out per-test views. */
export interface ServiceWorkersTracker {
    /** Spread into `playwright[browserName].launch({ args })` BEFORE start(). */
    readonly launchArgs: readonly string[];
    /** Spread into `launch({ firefoxUserPrefs })` BEFORE start(). */
    readonly firefoxUserPrefs: Readonly<{ [key: string]: string | number | boolean }>;

    start(): Promise<void>;

    createObserverForTest(testInfo: TestInfo, context: BrowserContext): SwObserver;

    destroyObserverForTest(testInfo: TestInfo, context: BrowserContext): Promise<void>;

    /** Firefox waits up to waitForClosedMs per SW for the shared registry to
     * drain before closing the RDP connection. Chromium ignores it. */
    stop(waitForClosedMs?: number): Promise<void>;
}

export interface SwObserver {
    on(event: 'serviceworker', listener: (sw: ObservedServiceWorker) => void): void;

    /**
     * Cache-bypass reload. Does NOT bypass the SW fetch handler on either
     * engine (that needs Chromium's `Network.setBypassServiceWorker` or UI
     * Shift-Refresh, neither wired here). Ack resolves on reload INITIATION;
     * chain `page.waitForLoadState` for completion.
     *   Chromium: CDP `Page.reload({ ignoreCache: true })`
     *   Firefox:  RDP `windowGlobalTarget.reload({ options: { force: true } })`
     */
    sendHardReload(page: Page): Promise<void>;

    serviceWorkers(): ObservedServiceWorker[];

    getAllServiceWorkers(): ObservedServiceWorker[];
}

/** SW lifecycle rank. Transitions must monotonically increase (lower value
 * → higher value); backwards transitions warn via FirefoxObservedSw.setState.
 * `Closed` is our terminal state (not a spec state) — SW is fully gone. */
enum SwState {
    Unknown = 0,
    Evaluating = 1,
    Installing = 2,
    Waiting = 3,
    Active = 4,
    Redundant = 5,
    Closed = 6,
    Ghost = 7,
}

/** Slot kinds as Firefox registrations expose them — browser-side vocabulary.
 * The sync pass reads `r.evaluatingWorker`, `r.installingWorker`, etc. and
 * tags each with its kind, then translates to our SwState via SLOT_TO_STATE. */
type SlotKind = 'evaluating' | 'installing' | 'waiting' | 'active';

/** Explicit boundary between "what the browser said" and "our state machine." */
const SLOT_TO_STATE: Record<SlotKind, SwState> = {
    evaluating: SwState.Evaluating,
    installing: SwState.Installing,
    waiting: SwState.Waiting,
    active: SwState.Active,
};

type RdpPacket = { from?: string; type?: string; error?: string; message?: string } & Record<
    string,
    unknown
>;

interface SwRegistration {
    /** ServiceWorkerRegistrationActor — target of {type:'start'}. */
    actor?: string;
    scope?: string;
    url?: string;
    evaluatingWorker?: SwRegistrationSlot | null;
    activeWorker?: SwRegistrationSlot | null;
    waitingWorker?: SwRegistrationSlot | null;
    installingWorker?: SwRegistrationSlot | null;
}

interface SwRegistrationSlot {
    id?: string;
}

class ObservedSw implements ObservedServiceWorker {
    public state: SwState = SwState.Unknown;
    protected _pendingConsole: SwConsoleMessage[] = [];
    protected _consoleListeners: ((msg: SwConsoleMessage) => void)[] = [];
    private _closeListeners: (() => void)[] = [];

    constructor(protected _url: string) {
    }

    url(): string {
        return this._url;
    }

    get isClosed(): boolean {
        return this.state >= SwState.Closed;
    }

    on(event: 'console', listener: (msg: SwConsoleMessage) => void): void;
    on(event: 'close', listener: () => void): void;
    on(
        event: 'console' | 'close',
        listener: ((msg: SwConsoleMessage) => void) | (() => void),
    ): void {
        if (event === 'console') {
            const cb = listener as (msg: SwConsoleMessage) => void;
            this._consoleListeners.push(cb);
            const pending = this._pendingConsole;
            this._pendingConsole = [];
            for (const msg of pending) cb(msg);
        } else {
            const cb = listener as () => void;
            this._closeListeners.push(cb);
            if (this.state === SwState.Closed) cb();
        }
    }

    emitConsole(msg: SwConsoleMessage): void {
        if (this._consoleListeners.length === 0) {
            this._pendingConsole.push(msg);
            return;
        }
        for (const cb of this._consoleListeners) cb(msg);
    }

    setState(state: SwState): void {
        if (this.state === state) return;
        debugLog(`SW state ${this.state} → ${state} `);
        this.state = state;
        if (state === SwState.Closed) {
            for (const cb of this._closeListeners) cb();
        }
    }

    async waitForClose(timeoutMs = 30_000): Promise<void> {
        if (this.state === SwState.Closed) return;
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(
                () =>
                    reject(
                        new Error(
                            `ObservedServiceWorker.waitForClose timeout: ` +
                            `state=${this.state} ` +
                            `url=${this._url}`,
                        ),
                    ),
                timeoutMs,
            );
            this._closeListeners.push(() => {
                clearTimeout(t);
                resolve();
            });
        });
    }
}

/** Firefox-specific SW: adds RDP transport state (uuid, actors, cancel) +
 * test-ownership fields (claimedBy, scope) directly as fields — no nested
 * context object. uuid is required at construction so it's never null. */
class FirefoxObservedSw extends ObservedSw {
    protected _consoleStarted = false;
    public actor: string | null = null;
    public consoleActor: string | null = null;
    public cancel: (() => void) | null = null;
    // Firefox fires target-available-form per lifecycle phase (evaluating →
    // installing → waiting → active) for the same uuid. Attach only once —
    // otherwise `getCachedMessages` is called multiple times and delivers the
    // early install-tick messages (`Security SW installing`, `skipping
    // waiting for activation`) more than once.
    public consoleAttachStarted = false;

    public scope = '';

    constructor(
        public readonly uuid: string,
        public readonly testId: string,
        url: string | null,
    ) {
        if (url === null) {
            throw new Error(`Invalid url for ${uuid}`);
        }
        super(url);
    }

    setActors({ actor, consoleActor }: { actor: string; consoleActor: string }): void {
        if (this.actor === actor && this.consoleActor === consoleActor) return;
        if (this.actor !== null || this.consoleActor !== null) {
            debugLog('FirefoxObservedSw.setActor overwriting', actor, consoleActor, this);
        }
        this.actor = actor;
        this.consoleActor = consoleActor;
    }

    setScope(scope: string): void {
        this.scope = scope;
    }

    setState(state: SwState): void {
        // Monotonicity: SW lifecycle moves forward, never backwards.
        // Loud warn surfaces the bug (Firefox behaving unexpectedly, or
        // our own ordering race). Doesn't block — still assigns, so
        // downstream behavior stays observable.
        if (state < this.state) {
            console.warn('FirefoxObservedSw.setState backwards transition', {
                uuid: this.uuid,
                url: this._url,
                old: SwState[this.state],
                new: SwState[state],
            });
        }
        debugLog(
            `SW state ${SwState[this.state]} → ${SwState[state]} ` +
            `(uuid=${this.uuid}, url=${this._url}, testId=${this.testId})`,
        );
        super.setState(state);
    }

    startConsole(cached: SwConsoleMessage[]) {
        const pending = this._pendingConsole;
        const sameEmission = (a: SwConsoleMessage, b: SwConsoleMessage) => {
            if (a.type() !== b.type()) return false;
            const at = a.rdpPacket as { message?: { timeStamp?: number } };
            const bt = b.rdpPacket as { message?: { timeStamp?: number } };
            if (at.message?.timeStamp !== bt.message?.timeStamp) {
                return false;
            }
            return a.text() == b.text();
        };

        let overlap = 0;
        const maxN = Math.min(cached.length, pending.length);
        for (let n = maxN; n > 0; n--) {
            let match = true;
            for (let i = 0; i < n; i++) {
                if (!sameEmission(cached[cached.length - n + i], pending[i])) {
                    match = false;
                    break;
                }
            }
            if (match) {
                overlap = n;
                break;
            }
        }
        this._pendingConsole = [...cached, ...pending.slice(overlap)];
        if (this._consoleListeners.length > 0) {
            for (const cb of this._consoleListeners) {
                for (const msg of this._pendingConsole) cb(msg);
            }
        }
        this._consoleStarted = true;
    }

    emitConsole(msg: SwConsoleMessage): void {
        if (!this._consoleStarted) {
            this._pendingConsole.push(msg);
            return;
        }
        super.emitConsole(msg);
    }

}

class ChromiumServiceWorkersTracker implements ServiceWorkersTracker {
    readonly launchArgs: readonly string[] = [];
    readonly firefoxUserPrefs: Readonly<Record<string, boolean>> = {};
    private readonly swByWorker = new Map<Worker, ObservedSw>();
    private readonly listeners: ((sw: ObservedServiceWorker) => void)[] = [];

    async start(): Promise<void> {
    }

    createObserverForTest(_testInfo: TestInfo, context: BrowserContext): SwObserver {
        context.on('serviceworker', (worker: Worker) => {
            if (this.swByWorker.has(worker)) return;
            const sw = new ObservedSw(worker.url());
            this.swByWorker.set(worker, sw);
            worker.on('console', (msg: ConsoleMessage) => {
                if (sw.isClosed) {
                    console.warn('Got a console message after SW is closed', sw.url(), msg);
                } else {
                    sw.emitConsole({ text: () => msg.text(), type: () => msg.type() });
                }
            });
            worker.on('close', () => sw.setState(SwState.Closed));
            for (const cb of this.listeners) cb(sw);
        });
        return {
            on: (_event, listener) => {
                this.listeners.push(listener);
                for (const sw of this.swByWorker.values()) listener(sw);
            },
            serviceWorkers: () => [...this.swByWorker.values()],
            getAllServiceWorkers: () => [...this.swByWorker.values()],
            sendHardReload: async (page: Page) => {
                const client = await page.context().newCDPSession(page);
                try {
                    await client.send('Page.reload', { ignoreCache: true });
                } finally {
                    await client.detach();
                }
            },
        };
    }

    async destroyObserverForTest(_testInfo: TestInfo, context: BrowserContext): Promise<void> {
        try {
            // context.close triggers worker.on('close') → sw.setState('closed'),
            // which resolves each tracked SW's waitForClose. Playwright will
            // close the context again at its own fixture teardown; the second
            // close is a benign no-op.
            await context.close();
            await allSettledOrLog(
                [...this.swByWorker.values()].map((sw) => sw.waitForClose(10_000)),
                '[sw-detection:chromium] waitForClose failed in destroyObserverForTest',
            );
        } catch (err) {
            console.warn('[sw-detection:chromium] error in destroyObserverForTest', err);
        } finally {
            this.listeners.length = 0;
            this.swByWorker.clear();
        }
    }

    async stop(_waitForClosedMs?: number): Promise<void> {
        this.listeners.length = 0;
    }
}

/** Minimal Mozilla RDP wire client: connect, per-actor request/response FIFO,
 * unsolicited events as EventEmitter. Throws on malformed frames. */
export class FirefoxRdpClient extends EventEmitter {
    private static readonly KNOWN_EVENT_TYPES = new Set([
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
        'target-available-form',
        'target-destroyed-form',
        'forwardingCancelled',
        'tabNavigated',
        'descriptor-destroyed',
        'networkEvent',
        'newSource',
        'resource-available-form',
        'resource-updated-form',
        'resource-destroyed-form',
    ]);

    private socket: net.Socket | null = null;
    private buffer = Buffer.alloc(0);
    // Queue entries carry both a packet handler (for normal acks) and a cancel
    // callback (so external events — target-destroyed-form, socket close — can
    // synchronously reject pending resolvers instead of making them wait for
    // their timeout). Matches Firefox DevTools' front-pool rejection pattern.
    private readonly queues = new Map<
        string,
        Array<{
            onPacket: (p: RdpPacket) => void;
            onCancel: (reason: string) => void;
        }>
    >();
    private _greetingConsumed = false;
    private stopped = false;

    constructor(
        private readonly socketPath: string,
        handlers: {
            onTargetAvailable: (p: RdpPacket) => unknown;
            onTargetDestroyed: (p: RdpPacket) => unknown;
            onConsolePacket: (p: RdpPacket) => unknown;
            onRegistrationListChanged: (p: RdpPacket) => unknown;
        },
    ) {
        super();
        this._onEvent('type:target-available-form', handlers.onTargetAvailable);
        this._onEvent('type:target-destroyed-form', handlers.onTargetDestroyed);
        this._onEvent('type:consoleAPICall', handlers.onConsolePacket);
        this._onEvent('type:pageError', handlers.onConsolePacket);
        this._onEvent(
            'type:serviceWorkerRegistrationListChanged',
            handlers.onRegistrationListChanged,
        );
        // Per-registration event (from=serviceWorkerRegistrationXX). Fires on
        // lifecycle transitions AND when a previously-idle SW spins up for a
        // fetch event — our cue to re-attach a detached live SW.
        this._onEvent('type:registration-changed', handlers.onRegistrationListChanged);
    }

    /** Open the socket, wait for Gecko's greeting, then bring up the SW
     * watcher. Call AFTER `browser.launch` so the debugger-server socket exists. */
    async start(timeoutMs = 30_000): Promise<void> {
        // Gecko sends the greeting unprompted from 'root' right after connect.
        // Pre-queue a handler so it matches the FIFO like any other root ack —
        // removes the special-case in _route.
        const greetingPromise = new Promise<RdpPacket>((resolve, reject) => {
            const q = this.queues.get('root') ?? [];
            q.push({
                onPacket: resolve,
                onCancel: (reason) =>
                    reject(new Error(`FirefoxRdpClient: greeting cancelled: ${reason}`)),
            });
            this.queues.set('root', q);
        });

        this.socket = net.createConnection(this.socketPath);
        this.socket.on('data', (chunk: Buffer) => this._onData(chunk));
        this.socket.on('error', (e) => this.emit('socket-error', e));
        this.socket.on('close', () => {
            this.stopped = true;
            // Drain every pending resolver — none can possibly ack now.
            // Follows Firefox DevTools' transport-closed rejection discipline.
            this._drainAllQueues('socket closed');
            this.emit('socket-close');
        });
        const connectPromise = new Promise<void>((resolve, reject) => {
            this.socket!.once('connect', () => resolve());
            this.socket!.once('error', reject);
        });
        await Promise.race([
            connectPromise.then(() => greetingPromise),
            new Promise<never>((_, reject) =>
                setTimeout(
                    () => reject(new Error('FirefoxRdpClient: connection timeout')),
                    timeoutMs,
                ),
            ),
        ]);
    }

    async stop(): Promise<void> {
        if (this.stopped) return;
        this.stopped = true;
        this.socket.destroy();
    }

    async listTabs(timeoutMs = 3_000): Promise<Array<{ actor: string; url: string }>> {
        const resp = await this._request('root', { type: 'listTabs' }, timeoutMs);
        const tabs = (resp.tabs as Array<{ actor?: string; url?: string }> | undefined) ?? [];
        return tabs
            .filter(
                (t): t is { actor: string; url: string } =>
                    typeof t.actor === 'string' && typeof t.url === 'string',
            )
            .map((t) => ({ actor: t.actor, url: t.url }));
    }

    async getTabFrameActor(tabActor: string, timeoutMs = 3_000): Promise<string> {
        const resp = await this._request(tabActor, { type: 'getTarget' }, timeoutMs);
        const wgActor = (resp as { frame?: { actor?: string } }).frame?.actor;
        if (!wgActor) throw new Error(`${tabActor}.getTarget did not return frame.actor`);
        return wgActor;
    }

    async reloadFrame(wgActor: string, force = true, timeoutMs = 5_000): Promise<void> {
        // Ack is `{from: wgActor}`; _request validates from.
        await this._request(wgActor, { type: 'reload', options: { force } }, timeoutMs);
    }

    /** Fire-and-forget request. Queues a handler so the ack has somewhere to
     * land, but no caller awaits. No timeout: the entry lives until the ack
     * arrives (onAck), target-destroyed cancels it (onCancel), or the socket
     * closes (drained). Use when the ack is a confirmation signal, not a
     * value we need to block on. */
    _sendAsync(
        to: string,
        payload: Record<string, unknown>,
        handlers: { onAck: (p: RdpPacket) => void; onCancel?: (reason: string) => void },
    ): void {
        if (this.stopped) {
            handlers.onCancel?.('socket closed');
            return;
        }
        const q = this.queues.get(to) ?? [];
        this.queues.set(to, q);
        q.push({
            onPacket: handlers.onAck,
            onCancel:
                handlers.onCancel ??
                ((r) => debugLog('_sendAsync canceled', { to, type: payload.type, reason: r })),
        });
        const body = JSON.stringify({ to, ...payload });
        debugLog('tx', body);
        this.socket.write(`${Buffer.byteLength(body, 'utf8')}:${body}`);
    }

    /** Fire-and-forget stopListeners. onStopped runs on ack arrival (the
     * consoleActor is confirmed reaped). onCancel runs if target-destroyed or
     * socket close drains the entry first. */
    stopSwConsolePipeAsync(
        consoleActor: string,
        onStopped: () => void,
        onCancel?: (reason: string) => void,
    ): void {
        this._sendAsync(
            consoleActor,
            { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
            {
                onAck: () => {
                    debugLog('rx', `stopListeners ack ${consoleActor} (async)`);
                    onStopped();
                },
                onCancel:
                    onCancel ??
                    ((r) => debugLog('stopListeners canceled', { consoleActor, reason: r })),
            },
        );
    }

    async startSwConsolePipe(consoleActor: string, timeoutMs = 20_000): Promise<void> {
        // Ack shape: `{from, startedListeners: <array of NEWLY activated listeners>}`.
        // Gecko omits already-active listeners from startedListeners, so asserting
        // the request echo is wrong. _request's from-check + no-error is enough.
        const resp = await this._request(
            consoleActor,
            { type: 'startListeners', listeners: ['ConsoleAPI', 'PageError'] },
            timeoutMs,
        );
        debugLog('rx', `startListeners ack ${consoleActor}: ${JSON.stringify(resp)}`);
    }

    // Best-effort: callers run this during teardown or SW retirement, where
    // the actor is often racing target-destroyed. Timeout / cancelled /
    // target destroyed / socket closed are the expected race outcomes and
    // get swallowed with a debug line tagged by `context`. Anything else
    // bubbles — those are real bugs.
    async stopSwConsolePipe(
        consoleActor: string,
        timeoutMs = 20_000,
        context = 'stopSwConsolePipe',
    ): Promise<void> {
        try {
            // Symmetric to startSwConsolePipe: stoppedListeners is only the newly
            // deactivated set, not the requested set.
            const resp = await this._request(
                consoleActor,
                { type: 'stopListeners', listeners: ['ConsoleAPI', 'PageError'] },
                timeoutMs,
            );
            debugLog('rx', `stopListeners ack ${consoleActor}: ${JSON.stringify(resp)}`);
        } catch (e) {
            if (
                !/timeout|cancelled|target destroyed|socket closed/.test(
                    String((e as Error)?.message ?? e),
                )
            )
                throw e;
            debugLog(`${context} timeout (expected race)`, { consoleActor });
        }
    }

    async getCachedSwConsoleMessages(
        consoleActor: string,
        timeoutMs = 30_000,
    ): Promise<RdpPacket[]> {
        const resp = await this._request(
            consoleActor,
            { type: 'getCachedMessages', messageTypes: ['ConsoleAPI', 'PageError'] },
            timeoutMs,
        );
        return (resp.messages as RdpPacket[] | undefined) ?? [];
    }

    async listServiceWorkerRegistrations(timeoutMs = 5_000): Promise<SwRegistration[]> {
        const resp = await this._request(
            'root',
            { type: 'listServiceWorkerRegistrations' },
            timeoutMs,
        );
        return (resp.registrations as SwRegistration[] | undefined) ?? [];
    }

    /** reg.start — triggers Firefox to spawn a worker thread + fresh
     * WorkerTargetActor (announced via target-available-form). */
    async startServiceWorkerRegistration(
        registrationActor: string,
        timeoutMs = 5_000,
    ): Promise<void> {
        // Ack is `{from: registrationActor}`; the real signal is the
        // subsequent target-available-form event. _request validates from.
        await this._request(registrationActor, { type: 'start' }, timeoutMs);
    }

    /** reg.unregister — removes the registration from Firefox's SW storage.
     * Prevents the post-context-close respawn behavior: no registration, no
     * respawn. Called during test teardown BEFORE context.close so there's
     * nothing left for Firefox to reanimate.
     *
     * Accepts `string | undefined` so callers can pass `reg.actor` directly
     * without pre-filtering; a registration without an actor is a no-op since
     * there's nothing to address. */
    async unregisterServiceWorkerRegistration(
        registrationActor: string | undefined,
        timeoutMs = 5_000,
    ): Promise<void> {
        if (!registrationActor) return;
        const resp = await this._request(registrationActor, { type: 'unregister' }, timeoutMs);
        debugLog('rx', `unregister ack ${registrationActor}: ${JSON.stringify(resp)}`);
    }

    async getProcessActor(id = 0, timeoutMs = 20_000): Promise<string> {
        const resp = await this._request('root', { type: 'getProcess', id }, timeoutMs);
        const pd = resp.processDescriptor as
            | { actor?: string; traits?: { watcher?: boolean } }
            | undefined;
        if (!pd?.actor) {
            throw new Error(`root.getProcess(${id}) returned no processDescriptor.actor`);
        }
        if (pd.traits?.watcher !== true) {
            throw new Error(
                `root.getProcess(${id}) processDescriptor lacks traits.watcher — this Firefox ` +
                `cannot expose a watcher actor, SW observation is impossible. traits=${JSON.stringify(pd.traits)}`,
            );
        }
        return pd.actor;
    }

    async getWatcherActor(procActor: string, timeoutMs = 20_000): Promise<string> {
        const resp = await this._request(procActor, { type: 'getWatcher' }, timeoutMs);
        const actor = resp.actor as string | undefined;
        const traits = resp.traits as { service_worker?: boolean } | undefined;
        if (!actor) throw new Error(`${procActor}.getWatcher returned no actor`);
        if (traits?.service_worker !== true) {
            throw new Error(
                `${procActor}.getWatcher returned a watcher without traits.service_worker — ` +
                `this Firefox cannot observe SW targets. traits=${JSON.stringify(traits)}`,
            );
        }
        return actor;
    }

    async watchTargets(watcherActor: string, timeoutMs = 40_000): Promise<void> {
        // Ack is just `{from: watcherActor}`; _request validates from.
        // Targets arrive separately via target-available-form events.
        await this._request(
            watcherActor,
            { type: 'watchTargets', targetType: 'service_worker' },
            timeoutMs,
        );
    }

    async unwatchTargets(watcherActor: string, timeoutMs = 2_000): Promise<void> {
        await this._request(
            watcherActor,
            { type: 'unwatchTargets', targetType: 'service_worker' },
            timeoutMs,
        );
    }

    /** Reject every pending resolver on the given actor's queue. Called when
     * we learn the actor is gone (target-destroyed-form), so pending requests
     * fail immediately with a distinct "target destroyed" error instead of
     * grinding out their timeout window. */
    rejectQueuedFor(actor: string, reason: string): void {
        const q = this.queues.get(actor);
        if (!q || q.length === 0) return;
        const entries = q.splice(0, q.length);
        for (const e of entries) e.onCancel(reason);
    }

    private _drainAllQueues(reason: string): void {
        for (const [actor, q] of this.queues) {
            if (q.length === 0) continue;
            const entries = q.splice(0, q.length);
            debugLog('draining queue', { actor, count: entries.length, reason });
            for (const e of entries) e.onCancel(reason);
        }
    }

    private _onEvent(event: string, handler: (p: RdpPacket) => unknown): void {
        this.on(event, (p: RdpPacket) => {
            try {
                const result = handler(p);
                if (result instanceof Promise) {
                    result.catch((e) =>
                        console.error(`[sw-detection:firefox/rdp] ${event} handler rejected`, e, p),
                    );
                }
            } catch (e) {
                console.error(`[sw-detection:firefox/rdp] ${event} handler threw`, e, p);
            }
        });
    }

    private async _request(
        to: string,
        payload: Record<string, unknown>,
        timeoutMs = 20_000,
    ): Promise<RdpPacket> {
        if (this.stopped) throw new Error(`FirefoxRdpClient: socket closed; cannot send to ${to}`);
        return new Promise<RdpPacket>((resolve, reject) => {
            const q = this.queues.get(to) ?? [];
            this.queues.set(to, q);
            const entry = {
                onPacket: (p: RdpPacket) => {
                    clearTimeout(timer);
                    if (p.error) {
                        reject(
                            new Error(
                                `RDP error (${String(p.error)}) from ${to} for type=${String(payload.type)}: ${String(p.message ?? '')}`,
                            ),
                        );
                        return;
                    }
                    // Routing is by-actor FIFO, so the resolved packet must have
                    // from=to. If it doesn't, something is structurally wrong in
                    // _route or the queues — fail loud before the caller is misled.
                    if (p.from !== to) {
                        reject(
                            new Error(
                                `FirefoxRdpClient._request: ack from=${String(p.from)} does not match sent to=${to} ` +
                                `for type=${String(payload.type)} — RDP routing broken.`,
                            ),
                        );
                        return;
                    }
                    resolve(p);
                },
                onCancel: (reason: string) => {
                    clearTimeout(timer);
                    reject(
                        new Error(
                            `FirefoxRdpClient.request cancelled: to=${to} type=${String(payload.type)} reason=${reason}`,
                        ),
                    );
                },
            };
            const timer = setTimeout(() => {
                const i = q.indexOf(entry);
                if (i >= 0) q.splice(i, 1);
                reject(
                    new Error(
                        `FirefoxRdpClient.request timeout: to=${to} type=${String(payload.type)} after ${timeoutMs}ms`,
                    ),
                );
            }, timeoutMs);
            q.push(entry);
            const body = JSON.stringify({ to, ...payload });
            debugLog('tx', body);
            this.socket.write(`${Buffer.byteLength(body, 'utf8')}:${body}`);
        });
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
                    `FirefoxRdpClient: malformed length prefix "${lenStr}" in RDP stream`,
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
                    `FirefoxRdpClient: malformed JSON RDP packet: ${body.slice(0, 200)}`,
                );
            }
            this._route(p);
        }
    }

    private _route(p: RdpPacket): void {
        debugLog('rx', JSON.stringify(p));
        const from = p.from;
        if (!from) {
            console.warn('Got a packet with no from', p);
            return;
        }
        // Greeting is the first packet from root, always. Anything else first
        // is a protocol violation — surface it rather than silently misroute.
        if (!this._greetingConsumed) {
            if (from !== 'root' || !('applicationType' in p)) {
                throw new Error(
                    `FirefoxRdpClient: expected greeting as first packet, got from=${from} type=${String(p.type ?? '')} keys=${Object.keys(p).join(',')}`,
                );
            }
            this._greetingConsumed = true;
        }
        if (!p.type) {
            // Ack: must match a queued handler.
            const entry = this.queues.get(from)?.shift();
            if (!entry) {
                if (p.error === 'noSuchActor') {
                    debugLog('[now rdp] late noSuchActor (benign race)', p);
                } else {
                    console.warn('[rdp] unsolicited ack (no queued handler)', p);
                }
                return;
            }
            entry.onPacket(p);
            return;
        }
        // Event path. Warn on unknown event types so protocol drift surfaces.
        const t = p.type;
        if (!FirefoxRdpClient.KNOWN_EVENT_TYPES.has(t)) {
            console.warn('[rdp] unknown event type (not in KNOWN_EVENT_TYPES allowlist)', {
                from,
                type: t,
            });
        }
        this.emit(`type:${t}`, p);
    }
}

/** Single-flight + tail re-run. Concurrent trigger() callers share the
 * in-flight promise; if any arrives while work is running, work runs once more
 * after it finishes. Lets event handlers "knock" without stacking RPC calls
 * while guaranteeing no knock is lost. */
class CoalescingRunner<T> {
    private inFlight: Promise<T> | null = null;
    private pending = false;

    constructor(private readonly work: () => Promise<T>) {
    }

    /** All callers triggered during a single in-flight run share the same
     * eventual value — the result of the LAST work() invocation in the
     * coalesced batch. Latest state, not earliest. */
    trigger(): Promise<T> {
        if (this.inFlight) {
            this.pending = true;
            return this.inFlight;
        }
        this.inFlight = (async () => {
            let result!: T;
            try {
                do {
                    this.pending = false;
                    result = await this.work();
                } while (this.pending);
                return result;
            } finally {
                this.inFlight = null;
            }
        })();
        return this.inFlight;
    }
}

class FirefoxServiceWorkersTracker implements ServiceWorkersTracker {
    readonly launchArgs: readonly string[];
    readonly firefoxUserPrefs: Readonly<Record<string, boolean>>;
    readonly rdp: FirefoxRdpClient;
    private readonly swRegistrationPoller = new CoalescingRunner(() =>
        this._syncRegistrationsPass(),
    );

    private watcherActor: string | null = null;
    private readonly trackedSWs = new Map<string, FirefoxObservedSw>();

    // `stopping` is true while any teardown is active — per-test
    // (destroyObserverForTest) OR final (stop()). Flipped back to false at the
    // end of a per-test teardown, UNLESS stop() has already been called, in
    // which case it stays true. `stopped` is the one-way terminal marker,
    // used to make stop() idempotent and to pin `stopping` after final teardown.
    private stopping = false;
    private stopped = false;

    private currentTestInfo: TestInfo | null = null;
    private readonly listeners: ((sw: ObservedServiceWorker) => void)[] = [];

    constructor(private readonly socketPath: string) {
        this.rdp = new FirefoxRdpClient(this.socketPath, {
            onTargetAvailable: (p) => this._onTargetAvailable(p),
            onTargetDestroyed: (p) => this._onTargetDestroyed(p),
            onConsolePacket: (p) => this._onConsolePacket(p),
            onRegistrationListChanged: (p) => {
                if (!this.currentTestInfo) return;
                debugLog('reg event → sync', p);
                void this.syncRegistrations();
            },
        });
        this.launchArgs = [`--start-debugger-server=${this.socketPath}`];
        this.firefoxUserPrefs = {
            'devtools.debugger.remote-enabled': true,
            'devtools.debugger.prompt-connection': false,
            'devtools.chrome.enabled': true,
            'devtools.serviceWorkers.testing.enabled': true,
        };
    }

    async start(): Promise<void> {
        await this.rdp.start();
        await this.syncRegistrations();
        const procActor = await this.rdp.getProcessActor(0);
        this.watcherActor = await this.rdp.getWatcherActor(procActor);
        await this.rdp.watchTargets(this.watcherActor);
    }

    createObserverForTest(testInfo: TestInfo, _context: BrowserContext): SwObserver {
        if (!this.rdp) {
            throw new Error('start must be called before createObserverForTest');
        }
        if (this.currentTestInfo) {
            throw new Error(
                `createObserverForTest: previous observer (test=${this.currentTestInfo.testId}) ` +
                `yet when creating one for test=${testInfo.testId}`,
            );
        }
        const liveSws = this.liveServiceWorkers();
        if (liveSws.length > 0) {
            console.warn(
                'Unexpected live sws',
                testInfo.title,
                testInfo.testId,
                this.allServiceWorkers(),
            );
        }
        this.currentTestInfo = testInfo;
        this.listeners.length = 0;
        return {
            on: (_event, listener) => {
                this.listeners.push(listener);
                for (const sw of this.serviceWorkers()) listener(sw);
            },
            serviceWorkers: () => [...this.serviceWorkers()],
            getAllServiceWorkers: () => [...this.allServiceWorkers()],
            sendHardReload: (page) => this.sendHardReload(page),
        };
    }

    async destroyObserverForTest(
        testInfo: TestInfo,
        context: BrowserContext,
        timeoutMs = 10_000,
    ): Promise<void> {
        try {
            this.stopping = true;

            const obs = this.currentTestInfo;
            if (!obs || obs.testId !== testInfo.testId) {
                console.warn(
                    `destroyObserverForTest: no matching observer for ${testInfo.testId} ` +
                    `(current=${obs?.testId ?? 'none'})`,
                );
            }
            const regs = await this.syncRegistrations();
            await allSettledOrLog(
                regs.map((r) => this.rdp.unregisterServiceWorkerRegistration(r.actor)),
                '[sw-detection:firefox/rdp] unregister failed in destroyObserverForTest',
            );
            await context.close();

            // Phase 1: poll until Firefox reports zero registrations. Each
            // syncRegistrations pass runs the retirement loop in
            // _syncRegistrationsPass, which closes any SW whose uuid is no
            // longer in a slot. When regs.length === 0, every tracked SW has
            // been through the retirement path and is in state 'closed'.
            const deadline = Date.now() + timeoutMs;
            let remaining = await this.syncRegistrations();
            while (remaining.length > 0 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 200));
                remaining = await this.syncRegistrations();
                await allSettledOrLog(
                    remaining.map((r) => this.rdp.unregisterServiceWorkerRegistration(r.actor)),
                    '[sw-detection:firefox/rdp] unregister failed in destroyObserverForTest',
                );
            }
            if (remaining.length > 0) {
                console.warn(
                    `[sw-detection:firefox/rdp] destroyObserverForTest: regs still present after ${timeoutMs / 1000}`,
                    testInfo.title,
                    testInfo.testId,
                    remaining,
                    this.allServiceWorkers(),
                );
                for (const sw of this.liveServiceWorkers()) {
                    sw.setState(SwState.Ghost);
                }
            }
        } catch (err) {
            console.warn('[sw-detection:firefox/rdp] error in destroyObserverForTest', err);
        } finally {
            this.currentTestInfo = null;
            // Don't un-stop if stop() has already pinned stopping to true.
            if (!this.stopped) this.stopping = false;
        }
    }

    async stop(waitForClosedMs = 10_000): Promise<void> {
        if (!this.rdp) {
            throw new Error('start must be called before stop');
        }
        if (this.stopped) return;
        this.stopped = true;
        this.stopping = true;

        const livesSws = this.liveServiceWorkers();
        if (livesSws.length > 0) {
            console.warn('There are still live service workers on stop', livesSws);
        }
        // Timeout per-SW rather than hang. Already-closed SWs short-circuit.
        await allSettledOrLog(
            livesSws.map((sw) => sw.waitForClose(waitForClosedMs)),
            '[sw-detection:firefox/rdp] waitForClose failed in tracker.stop',
        );

        // Teardown is best-effort: the actor may be racing with target-destroyed
        // (observed empirically — stopListeners sometimes acks in <1ms, sometimes
        // the ack is swallowed by concurrent target destruction). stopSwConsolePipe
        // handles the expected race outcomes internally.
        const teardowns: Promise<void>[] = [];
        for (const sw of livesSws) {
            const consoleActor = sw.consoleActor;
            if (!consoleActor) continue;
            teardowns.push(
                this.rdp.stopSwConsolePipe(consoleActor, 500, 'teardown stopSwConsolePipe'),
            );
        }
        await allSettledOrLog(
            teardowns,
            '[sw-detection:firefox/rdp] stopSwConsolePipe failed in tracker.stop',
        );

        if (this.watcherActor) {
            const watcherActor = this.watcherActor;
            try {
                await this.rdp.unwatchTargets(watcherActor, 500);
            } catch (e) {
                if (
                    !/timeout|cancelled|target destroyed|socket closed/.test(
                        String((e as Error)?.message ?? e),
                    )
                )
                    throw e;
                debugLog('teardown unwatchTargets timeout (expected teardown race)', {
                    watcherActor,
                });
            }
            this.watcherActor = null;
        }
        await this.rdp.stop();
        try {
            fs.rmSync(this.socketPath, { force: true });
        } catch {
            /* fine */
        }
    }

    serviceWorkers() {
        if (!this.currentTestInfo) {
            throw new Error(
                'serviceWorkers() called with no current test — tracker has no test to filter by. ' +
                'Call between createObserverForTest and destroyObserverForTest only.',
            );
        }
        const t = this.currentTestInfo.testId;
        return this.liveServiceWorkers().filter((s) => s.testId === t);
    }

    liveServiceWorkers() {
        return [...this.trackedSWs.values()].filter((s) => !s.isClosed);
    }

    allServiceWorkers() {
        return [...this.trackedSWs.values()];
    }

    async sendHardReload(onPage: Page): Promise<void> {
        if (!this.rdp) {
            throw new Error('start must be called before sendHardReload');
        }
        const pageUrl = onPage.url();
        const normalize = (u: string) => u.replace(/\/+$/, '');
        const target = normalize(pageUrl);
        const tabs = await this.rdp.listTabs();
        const tab = tabs.find((t) => normalize(t.url) === target);
        if (!tab) {
            throw new Error(
                `sendHardReload: no tab matches "${pageUrl}" in listTabs (found ${tabs.length})`,
            );
        }
        const wgActor = await this.rdp.getTabFrameActor(tab.actor);
        await this.rdp.reloadFrame(wgActor);
    }

    /** Fetch Gecko's current SW registration list and reconcile against
     * trackedSWs. Updates state/scope, fires close for retired uuid.
     * Await-returns only when the pass (and any tail re-run) completes —
     * callers can rely on local state being current after the `await`. */
    syncRegistrations(): Promise<SwRegistration[]> {
        return this.swRegistrationPoller.trigger();
    }

    private async _syncRegistrationsPass(): Promise<SwRegistration[]> {
        let regs: SwRegistration[];
        try {
            regs = await this.rdp.listServiceWorkerRegistrations();
        } catch (err) {
            console.warn(`error calling listServiceWorkerRegistrations`, err);
            return [];
        }
        debugLog(`poll regs: ${regs.length} registration(s)`, JSON.stringify(regs));

        // Between tests, we expect zero registrations
        if (this.currentTestInfo === null && regs.length > 0) {
            console.warn(
                '[sw-detection:firefox/rdp] between-tests poll saw lingering registrations',
                regs.map((r) => ({ actor: r.actor, scope: r.scope })),
            );
        }

        const liveUuids = new Set<string>();
        // Collects reg.start and stopSwConsolePipe promises so the pass drains
        // them before returning. Previously these were fire-and-forget (`void
        // X.catch(...)`), which meant their target-available/teardown effects
        // could land after destroyObserverForTest cleared currentObserver →
        // TRUE-ORPHAN. Draining here keeps those effects inside the pass.
        const pending: Promise<unknown>[] = [];
        for (const r of regs) {
            const scope = String(r.scope ?? '');
            const slots: Array<[SlotKind, SwRegistrationSlot | null | undefined]> = [
                ['evaluating', r.evaluatingWorker],
                ['installing', r.installingWorker],
                ['waiting', r.waitingWorker],
                ['active', r.activeWorker],
            ];
            for (const [kind, slot] of slots) {
                // slot is legitimately null when the registration has no SW
                // in that lifecycle stage (e.g. only active, no installing).
                if (!slot) continue;
                const uuid = typeof slot.id === 'string' ? slot.id : '';
                if (!uuid) {
                    console.warn('[sw-detection] slot present but no id', kind, slot);
                    continue;
                }
                // Unconditional _upsertSw: on brand-new it inserts + claims +
                // fans out; on re-wake it's idempotent (setActor(null) /
                // setConsoleActor(null) / setTestId(sameId) are all no-ops).
                const sw = this._upsertSw(uuid, r.url);
                if (sw) {
                    liveUuids.add(uuid);
                    sw.setScope(scope);
                    sw.setState(SLOT_TO_STATE[kind]); // browser slot-kind → our state
                }
            }

            // Keep-alive, so we get console messages
            const actor = r.actor;
            if (!this.stopping && actor) {
                // Collected and drained at end of pass — NO fire-and-forget.
                pending.push(
                    this.rdp.startServiceWorkerRegistration(actor).catch((err) => {
                        const msg = String((err as Error)?.message ?? err);
                        if (/noSuchActor|socket closed/.test(msg)) return;
                        console.warn('[sw-detection:firefox/rdp] reg.start failed', actor, msg);
                    }),
                );
            }
        }

        for (const sw of this.allServiceWorkers()) {
            if (liveUuids.has(sw.uuid)) continue;
            if (sw.isClosed) continue;
            // uuid is gone from every registration slot → Firefox has retired
            // this SW. Close NOW — we don't wait for target-destroyed-form
            // (unreliable, leaks ~29% per the capability probes). If actors
            // are still around, clean them up ourselves (mirrors what
            // _onTargetDestroyed would do if it ever arrived).
            sw.setState(SwState.Redundant);
            sw.cancel?.();
            if (sw.consoleActor) {
                const retiredConsoleActor = sw.consoleActor;
                // Kill any older in-flight requests on this actor first, then
                // queue the stopListeners fire-and-forget. Its queue entry
                // outlives this closure: on ack we debugLog (Firefox confirmed
                // the reap), on cancel we also debugLog. No late "unsolicited
                // ack" warn, no timeout racing Firefox.
                this.rdp.rejectQueuedFor(retiredConsoleActor, `retired: ${retiredConsoleActor}`);
                this.rdp.stopSwConsolePipeAsync(retiredConsoleActor, () => {
                    debugLog('retired SW consoleActor confirmed stopped', {
                        consoleActor: retiredConsoleActor,
                    });
                });
            }
            if (sw.actor) {
                this.rdp.rejectQueuedFor(sw.actor, `retired: ${sw.actor}`);
                sw.actor = null;
            }
            sw.cancel = null;
            sw.setState(SwState.Closed);
        }

        // Drain all collected RDP ops before returning. Keeping these inside
        // the pass guarantees that if syncRegistrations was called from
        // destroyObserverForTest, every reg.start / stopSwConsolePipe has
        // completed (success or caught failure) BEFORE we clear currentObserver.
        if (pending.length > 0) {
            await allSettledOrLog(
                pending,
                '[sw-detection:firefox/rdp] pending op failed in poll pass',
            );
        }
        return regs;
    }

    private async _onTargetAvailable(p: RdpPacket): Promise<void> {
        const parsed = this._parseSwTarget(p);
        if (!parsed) {
            console.warn('_onTargetAvailable error parsing target', p);
            return;
        }
        if (!this.currentTestInfo && !this.trackedSWs.has(parsed.uuid)) {
            // No observer AND first time we see this uuid — claim fan-out
            // inside _upsertSw will no-op and the SW will never be surfaced
            // to a test. Visible for diagnosis.
            console.warn(
                `[sw-detection pid=${process.pid}] TRUE-ORPHAN uuid=${parsed.uuid} url=${parsed.url}`,
                this.currentTestInfo?.title,
                p,
                this.allServiceWorkers(),
            );
        }
        debugLog('target-available-form received', {
            uuid: parsed.uuid,
            alreadyTracked: this.trackedSWs.has(parsed.uuid),
            url: parsed.url,
        });
        // _upsertSw handles brand-new detection, claim, and listener fan-out.
        // If the sync pass already claimed this SW via the sentinel path,
        // brandNew === false, and we just fill in the actors.
        const sw = this._upsertSw(parsed.uuid, parsed.url);
        if (sw) {
            sw.setActors(parsed);
            await this._attachConsolePipe(sw);
        }
        void this.syncRegistrations();
    }

    /** Return {t, actor} iff this packet carries a service_worker target with
     * an actor. Used by both target-available-form and target-destroyed-form. */
    private _parseSwTargetHead(p: RdpPacket): { t: Record<string, unknown>; actor: string } | null {
        const t = (p as { target?: Record<string, unknown> }).target;
        if (!t) {
            debugLog('target event with no target field', p);
            return null;
        }
        if (t.targetType !== 'service_worker') return null;
        const actor = typeof t.actor === 'string' ? t.actor : '';
        if (!actor) {
            console.warn('[sw-detection:firefox/rdp] SW target packet missing actor', p);
            return null;
        }
        return { t, actor };
    }

    private _parseSwTarget(
        p: RdpPacket,
    ): { actor: string; consoleActor: string; uuid: string; url: string } | null {
        const parsed = this._parseSwTargetHead(p);
        if (!parsed) return null;
        const { t, actor } = parsed;
        const consoleActor = typeof t.consoleActor === 'string' ? t.consoleActor : '';
        const uuid = typeof t.id === 'string' ? t.id : '';
        const url = typeof t.url === 'string' ? t.url : '';
        if (!consoleActor || !uuid || !url) {
            console.warn(
                '[sw-detection:firefox/rdp] service_worker target-available-form missing required field(s); ' +
                'the capability spec needs updating against the current Firefox.',
                { hasConsoleActor: !!consoleActor, hasId: !!uuid, hasUrl: !!url, rawTarget: t },
            );
            throw new Error('_onTargetAvailable missing firefox arguments');
        }
        return { actor, consoleActor, uuid, url };
    }

    /** Upsert a SW into the tracked registry.
     *
     * Called from TWO paths:
     *   - `_onTargetAvailable`: both actors non-null (Firefox announces the
     *     worker target).
     *   - `_syncRegistrationsPass` sentinel path: both actors null (we discover
     *     the uuid via a registration slot before its target-available-form
     *     arrives). `_onTargetAvailable` later fills in the actors via re-wake.
     *
     * Also owns observer announcement: on brand-new, if an observer is active,
     * claim the SW and fan out to `this.listeners`. Call sites don't repeat
     * this logic — single source of truth.
     */
    private _upsertSw(uuid: string, url: string): FirefoxObservedSw | null {
        const wasTracked = this.trackedSWs.has(uuid);
        if (!wasTracked) {
            if (!this.currentTestInfo) {
                throw new Error(
                    `_upsertSw: brand-new uuid=${uuid} with no active observer — ` +
                    `can't attribute to a test (url=${url})`,
                );
            }
            const testId = this.currentTestInfo.testId;
            this.trackedSWs.set(uuid, new FirefoxObservedSw(uuid, testId, url));
        }

        const sw = this.trackedSWs.get(uuid)!;
        debugLog(`_upsertSw: ${wasTracked ? 're-wake' : 'brand-new'} uuid=${uuid} url=${url}`, sw);
        if (sw.isClosed) {
            debugLog(
                `_upsertSw: re-upsert against closed SW ${uuid} ` +
                `(url=${sw.url()}, testId=${sw.testId}, ` +
                `hadActors=${sw.actor !== null || sw.consoleActor !== null}) — ` +
                `Gecko re-emitted or we cleaned up prematurely.`,
            );
            return null;
        }
        if (!wasTracked) {
            for (const cb of this.listeners) cb(sw);
        }
        return sw;
    }

    // Set up the console subscription + drain cached install-tick messages.
    // All errors are handled internally — this never throws.
    private async _attachConsolePipe(sw: FirefoxObservedSw): Promise<void> {
        if (this.stopping) {
            debugLog('_attachConsolePipe: tracker stopping before start', {
                url: sw.url(),
                uuid: sw.uuid,
            });
            return;
        }
        // One-shot per uuid. target-available-form re-fires per phase
        // transition; without this guard we'd call getCachedMessages
        // repeatedly and double-deliver install-tick messages.
        if (sw.consoleAttachStarted) {
            debugLog('_attachConsolePipe: already attached', {
                url: sw.url(),
                uuid: sw.uuid,
            });
            return;
        }
        sw.consoleAttachStarted = true;
        const consoleActor = sw.consoleActor!;
        try {
            await this._awaitCancellable(sw, this.rdp.startSwConsolePipe(consoleActor));
        } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            if (!/noSuchActor|target destroyed|target canceled/.test(msg)) {
                console.warn('[sw-detection:firefox/rdp] startListeners failed', {
                    url: sw.url(),
                    uuid: sw.uuid,
                    error: msg,
                });
            }
            return;
        }
        // Canceled by target-destroyed if the worker dies mid-call (Firefox
        // can hang getCachedMessages silently on a redundant worker — the
        // cancel hook prevents the wall-clock wait).
        let cached: SwConsoleMessage[] = [];
        try {
            const pkts = await this._awaitCancellable(
                sw,
                this.rdp.getCachedSwConsoleMessages(consoleActor),
            );
            cached = pkts.map((p) => this._shapeMessage(p));
        } catch (e) {
            cached = [{ text: () => 'getCached call error', type: () => 'invalid' }];
            const msg = String((e as Error)?.message ?? e);
            if (/noSuchActor|target destroyed|target canceled/.test(msg)) {
                debugLog('getCachedMessages canceled/dead', {
                    url: sw.url(),
                    uuid: sw.uuid,
                    msg,
                });
            } else {
                console.warn(
                    '[sw-detection:firefox/rdp] getCachedMessages failed',
                    {
                        url: sw.url(),
                        uuid: sw.uuid,
                        error: msg,
                    },
                    e,
                );
            }
        } finally {
            sw.startConsole(cached);
        }
    }

    /** Notify observers of a brand-new SW. Close is NOT decided here — poll
     * owns that. We trigger a poll separately after this call. */
    // Target can die mid-await. _onTargetDestroyed / poll breaks the wait via
    // sw.cancel() instead of us waiting for the wall-clock timeout.
    private _awaitCancellable<T>(sw: FirefoxObservedSw, promise: Promise<T>): Promise<T> {
        if (!sw.actor) return Promise.reject(new Error('target destroyed'));
        if (sw.cancel) throw new Error('_awaitCancellable: concurrent wait on same SW');
        return new Promise<T>((resolve, reject) => {
            sw.cancel = () => reject(new Error('target canceled'));
            promise.then(
                (v) => {
                    sw.cancel = null;
                    resolve(v);
                },
                (e) => {
                    sw.cancel = null;
                    reject(e);
                },
            );
        });
    }

    private _onTargetDestroyed(p: RdpPacket): void {
        // target-destroyed-form is informational — the uuid-slot disappearance
        // via syncRegistrations is our source of truth for cleanup. Fire a sync
        // pass to catch up (if Firefox hasn't already triggered one via
        // registration-changed) and let the retirement loop do the work.
        const parsed = this._parseSwTargetHead(p);
        if (!parsed) return;
        debugLog('_onTargetDestroyed: deferring to syncRegistrations', p, this.stopping);
        void this.syncRegistrations();
    }

    private _onConsolePacket(p: RdpPacket): void {
        const from = String(p.from ?? '');
        // Console packets' `from` is the consoleActor. Look up by that field
        // specifically — no cross-match with currentActor.
        const sw = this.allServiceWorkers().find((s) => s.consoleActor === from) ?? null;
        if (!sw) {
            console.warn(
                `got a message from ${from} with unknown SW`,
                p,
                this.currentTestInfo?.title,
                this.allServiceWorkers(),
            );
            return;
        }
        if (sw.isClosed || sw.testId !== this.currentTestInfo?.testId) {
            debugLog(
                `_onConsolePacket: packet for closed SW or wrong testId`,
                p,
                sw,
                this.currentTestInfo?.title,
                this.allServiceWorkers(),
            );
            return;
        }
        sw.emitConsole(this._shapeMessage(p));
    }

    /** Decode consoleAPICall / pageError into SwConsoleMessage. Live and
     * cached packets share the same nested shape in Firefox 150. */
    private _shapeMessage(p: RdpPacket): SwConsoleMessage {
        const t = String(p.type ?? '');
        if (t === 'consoleAPICall') {
            const m = (p as { message?: { arguments?: unknown[]; level?: string } }).message ?? {};
            const args = m.arguments ?? [];
            const RDP_LEVEL_TO_CHROME: Record<string, string> = {
                warn: 'warning',
                group: 'startGroup',
                groupCollapsed: 'startGroupCollapsed',
                groupEnd: 'endGroup',
            };
            const rawLevel = String(m.level ?? 'log');
            const level = RDP_LEVEL_TO_CHROME[rawLevel] ?? rawLevel;
            const text = args.map((a) => this._gripToString(a)).join(' ');
            return { text: () => text, type: () => level, rdpPacket: p };
        }
        if (t === 'pageError') {
            const pe = (p as { pageError?: { errorMessage?: string } }).pageError ?? {};
            return { text: () => String(pe.errorMessage ?? ''), type: () => 'error', rdpPacket: p };
        }
        console.warn('[sw-detection:firefox/rdp] _shapeMessage: unknown packet shape', {
            type: t,
            keys: Object.keys(p),
        });
        return { text: () => 'sw-detection parsing error', type: () => 'invalid', rdpPacket: p };
    }

    private _gripToString(val: unknown, nested = false): string {
        type RDPArg =
            | string
            | number
            | boolean
            | null
            | { type: 'null' | 'undefined' | 'Infinity' | '-Infinity' | 'NaN' | '-0' }
            | { type: 'symbol'; name?: string }
            | { type: 'BigInt'; text: string }
            | { type: 'longString'; initial: string }
            | {
            type: 'object';
            class?: string;
            displayString?: string;
            preview?: {
                kind?: string;
                items?: RDPArg[];
                length?: number;
                nodeName?: string;
                attributes?: Record<string, string>;
                name?: string;
                message?: string;
                ownProperties?: Record<string, { value?: RDPArg }>;
                wrappedValue?: RDPArg;
            };
        };
        const arg = val as RDPArg;
        if (arg === null) return 'null';
        if (typeof arg === 'string') return nested ? JSON.stringify(arg) : arg;
        if (typeof arg !== 'object') return String(arg);
        switch (arg.type) {
            // JSON.stringify coerces NaN/Infinity/undefined → null and -0 → 0, so
            // mirror that when nested (we're rebuilding what wire JSON.stringify
            // would have produced). Unnested: show the readable grip name.
            case 'null':
                return 'null';
            case 'undefined':
                return nested ? 'null' : 'undefined';
            case 'NaN':
            case 'Infinity':
            case '-Infinity':
                return nested ? 'null' : arg.type;
            case '-0':
                return nested ? '0' : '-0';
            case 'symbol':
                return `Symbol(${arg.name ?? ''})`;
            case 'BigInt':
                return `${arg.text}n`;
            case 'longString':
                return `${arg.initial}…`;
            case 'object': {
                const { class: cls = 'Object', preview: p } = arg;
                if (!p) return arg.displayString ?? `[object ${cls}]`;

                if (p.kind === 'ArrayLike' && p.items) {
                    const items = p.items.map((it) => this._gripToString(it, true)).join(',');
                    const more = (p.length ?? 0) > p.items.length ? ',…' : '';
                    return cls === 'Array'
                        ? `[${items}${more}]`
                        : `${cls}(${p.length}) [${items}${more}]`;
                }
                if (p.kind === 'DOMNode' && p.nodeName) {
                    const id = p.attributes?.id ? `#${p.attributes.id}` : '';
                    const c = p.attributes?.class
                        ? `.${p.attributes.class.trim().replace(/\s+/g, '.')}`
                        : '';
                    return `<${p.nodeName.toLowerCase()}${id}${c}>`;
                }
                if (p.kind === 'Error') return `${p.name ?? cls}: ${p.message ?? ''}`;
                if (p.ownProperties) {
                    const entries = Object.entries(p.ownProperties).map(
                        ([k, v]) =>
                            `${JSON.stringify(k)}:${v.value !== undefined ? this._gripToString(v.value, true) : 'null'}`,
                    );
                    const body = `{${entries.join(',')}}`;
                    return cls === 'Object' ? body : `${cls} ${body}`;
                }
                return p.wrappedValue !== undefined
                    ? this._gripToString(p.wrappedValue, nested)
                    : arg.displayString ?? `[object ${cls}]`;
            }
            default:
                return JSON.stringify(arg);
        }
    }
}

/** Factory. Caller must spread `tracker.launchArgs` / `firefoxUserPrefs` into
 * `browser.launch()` BEFORE calling `tracker.start()`. */
export function createServiceWorkersTracker(opts: {
    browserName: 'chromium' | 'firefox' | 'webkit';
    workerIndex: number;
}): ServiceWorkersTracker {
    if (opts.browserName === 'firefox') {
        // PID in path defends against stale sockets from a crashed prior run reusing this workerIndex.
        const socketPath = path.join(os.tmpdir(), `df-rdp-${process.pid}-${opts.workerIndex}.sock`);
        try {
            fs.rmSync(socketPath, { force: true });
        } catch {
            /* no stale socket */
        }
        return new FirefoxServiceWorkersTracker(socketPath);
    }
    if (opts.browserName === 'chromium') {
        return new ChromiumServiceWorkersTracker();
    }
    throw new Error('createServiceWorkersTracker: webkit is not supported');
}

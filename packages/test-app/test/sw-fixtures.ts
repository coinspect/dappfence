import type {
    APIRequestContext,
    Browser,
    BrowserContext,
    ConsoleMessage,
    Frame,
    Page,
    Request,
    TestInfo,
    Worker,
} from '@playwright/test';
import { expect, test as base } from '@playwright/test';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    createSwObserver,
    hardReloadFirefoxPage,
    type ObservedServiceWorker,
    type SwObserver,
} from './sw-detection';

/**
 * Per-worker Unix socket path for Firefox Remote Debugging Protocol.
 * Firefox launched with `--start-debugger-server=<path>` listens here; the
 * swHelper's SwObserver connects to the same path. PID defends against
 * stale sockets from crashed previous runs.
 */
export function firefoxRdpSocketPath(workerIndex: number): string {
    return path.join(os.tmpdir(), `df-rdp-${process.pid}-${workerIndex}.sock`);
}

/**
 * Minimum Firefox prefs required for a non-local client (Node test runner)
 * to connect to the DevTools server over the unix socket. Tested against
 * Firefox 150. Shared with capability regression tests.
 */
export const FIREFOX_RDP_PREFS: Record<string, boolean> = {
    'devtools.debugger.remote-enabled': true,
    'devtools.debugger.prompt-connection': false,
    'devtools.chrome.enabled': true,
    'devtools.serviceWorkers.testing.enabled': true,
};

declare global {
    interface Window {
        // unique identifier used to log messages
        pageId: string;
        // set by the Netlify CDP stub script; used to assert MATCH vs FILE_UNTRUSTED in filter tests
        __cdnScriptLoaded?: string;
    }
}

declare module '@playwright/test' {
    // TypeScript will merge this with the existing definition
    interface Browser {
        fakeTimeFile: string;
        isValidFakeTimeLib: boolean;
    }
}

export type ServiceWorkerWithClose = {
    url: () => string;
    waitUntilClosed: (timeout?: number) => Promise<ServiceWorkerWithClose>;
    closed: boolean;
};
export type InterceptPattern =
    | {
          pattern: string;
          formula?: 'default';
          args?: never;
          contentType?: string;
          statusCode?: number;
      }
    | {
          pattern: string;
          formula: 'unchanged';
          args?: never;
          contentType?: string;
          statusCode?: number;
      }
    | { pattern: string; formula: 'empty'; args?: never; contentType?: string; statusCode?: number }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | { pattern: string; formula: 'inject'; args: any; contentType?: string; statusCode?: number }
    | {
          pattern: string;
          formula: 'remap';
          args: {
              file?: string;
              inject?: string | [string, string];
              splitAt?: string;
              steps?: { inject?: string; content?: string; delay?: number }[];
          };
          contentType?: string;
          statusCode?: number;
      };

export type ServerTestParameters = {
    appName?: string;
    appVersion?: string;
    port?: number;
    responseHeaders?: { match: string; headers: Record<string, string> }[];
    saveResponses?: boolean;
    intercept?: InterceptPattern | InterceptPattern[];
};
export type ServerTestResponse = {
    testId: string;
    url: string;
    appName: string;
    appVersion: string;
    requestPath: string;
    filePath: string;
    result: string;
    body?: string | null;
};
export type SWHelper = {
    shortTestId: string;
    newPage: (pageName?: string) => Promise<Page>;
    storageGet: (onPage: Page, key: string) => Promise<string>;
    sendHardReload: (onPage?: Page) => Promise<void>;
    waitForServiceWorkers: (length: number) => Promise<ServiceWorkerWithClose[]>;
    /**
     * Snapshot of currently-known SWs. Browser-agnostic replacement for
     * `context.serviceWorkers()`, which Playwright documents as Chromium-only
     * — on Firefox that call always returns []. Backed by our SwObserver,
     * so it works identically on both engines.
     */
    getServiceWorkers: () => ServiceWorkerWithClose[];
    /**
     * All SW console messages observed so far in this test, in arrival order.
     * Returns a fresh copy; mutating it doesn't affect the live log. Snapshot
     * before an action, snapshot after, slice the tail → the messages that
     * action produced. Use for diff-based assertions and diagnostics.
     */
    getServiceWorkerMessages: () => Array<{
        swUrl: string;
        text: string;
        type: string;
        at: number;
    }>;
    consoleLogRegistration(registration: ServiceWorkerRegistration): void;
    waitForServiceWorkerActivation: (onPage?: Page) => Promise<string>;
    waitForServiceWorkerMessage: (msg: string) => Promise<{ worker: Worker; msg: ConsoleMessage }>;
    interceptAndModifyPageContent: {
        (pattern: InterceptPattern | InterceptPattern[]): Promise<void>;
        // Flat params are intentionally unchecked — use InterceptPattern[] for type safety
        (pattern: string, formula?: string, args?: string): Promise<void>;
    };
    clearIntercept(): Promise<void>;
    consoleLogDebug: (onPage?: Page) => void;
    playwrightDebug: (onPage?: Page) => void;
    requestDebug: (onPage?: Page) => Promise<void>;
    setVersion: (version: string, projectName?: string) => Promise<void>;
    setFakeTime: (time: string) => Promise<void>;
    setServerTestParameters: (testParameters?: ServerTestParameters) => Promise<void>;
    clearServerTestParameters: (port: number) => Promise<void>;
    getServerResponses: () => Promise<ServerTestResponse[]>;
    killAllServiceWorkers: (page: Page) => Promise<void>;
};

// Define the type for your new fixture
export type SWFixtures = { swHelper: SWHelper; swNoRoute: SWHelper };

/**
 * Switch on the security warning's advanced mode, which holds the block
 * details and the unlock zone. The switch's checkbox is visually hidden
 * under its label, so click the label as a user would; it is found by its
 * `for`, not its text, so this works whatever the page's language.
 */
export async function showAdvancedMode(page: Page) {
    await page.locator('label[for="df-advanced"]').click();
    await expect(page.getByRole('switch')).toBeChecked();
}

/**
 * Remove the site lock from the security warning (in advanced mode). Accept
 * the confirm() dialog yourself (page.on('dialog', …)) before calling this.
 */
export async function removeSiteLock(page: Page) {
    await showAdvancedMode(page);
    await page.getByRole('button', { name: 'Remove Site Lock' }).click();
}

function projectToAppName(projectName: string): string {
    const match = projectName.match(/^(.+)-(chromium|firefox)$/);
    if (!match) {
        throw new Error(
            `Unexpected Playwright project name "${projectName}": expected a "-chromium" or "-firefox" suffix. ` +
                `If you added a new browser to playwright.config.ts, update projectToAppName to accept it.`
        );
    }
    return match[1];
}

export function formatRequestLogMessage(r: Request) {
    const redirected = r.redirectedFrom();

    // We prefer to try instead of just checking if !r.serviceWorker()
    let frame: Frame;
    try {
        frame = r.frame();
    } catch (_e) {
        // frame() may throw for SW requests — ignore
    }

    return [
        r.serviceWorker() ? 'SW-Request' : '          ',
        r.isNavigationRequest() ? 'Navigation' : '          ',
        frame ? 'frame: ' + frame.url() : 'No-Frame',
        redirected ? 'redirect: ' + redirected.url() : 'No-Redirect',
        r.method(),
        r.url(),
    ];
}

function initScript({ page_key, sw_url }) {
    console.log(`${page_key} init script for page ${window.location.href} ${sw_url}`);
    // Sometimes we are too early, and we get an empty registration, so we loop over and wait (only use it for debug)
    (async () => {
        const states = ['waiting', 'installing', 'active'];
        const registrationInstances = [];
        const swInstances = new Set<ServiceWorker>();
        const swXRegistration = new Map<number, ServiceWorker[]>();
        if (!navigator.serviceWorker) {
            console.log(`${page_key} no navigator.serviceWorker`);
            return;
        }
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            const controller = navigator.serviceWorker.controller;
            console.log(`${page_key} controllerchange ${controller?.scriptURL}`);
            // TODO: search it in the swXRegistration
        });
        while (true) {
            const registrations = await window.navigator.serviceWorker.getRegistrations();
            for (const registration of registrations) {
                let rIdx = registrationInstances.indexOf(registration);
                if (rIdx < 0) {
                    registrationInstances.push(registration);
                    rIdx = registrationInstances.length - 1;
                    swXRegistration[rIdx] = [];
                    console.log(
                        `${page_key} got new registration ${rIdx} for scope ${registration.scope}`
                    );
                }
                for (const state of states) {
                    if (!registration[state]) {
                        continue;
                    }
                    const sw = registration[state];

                    const swIdx = swXRegistration[rIdx].indexOf(sw);
                    if (swIdx < 0) {
                        console.log(
                            `${page_key} found new service worker ${sw.scriptURL} in registration ${rIdx} and state ${state}`
                        );
                        swXRegistration[rIdx].push(sw);
                    }

                    if (!swInstances.has(sw)) {
                        console.log(
                            `${page_key} new service worker ${sw.scriptURL} state ${state}, current state ${sw.state}`
                        );
                        swInstances.add(sw);
                        sw.addEventListener('statechange', (e: unknown) => {
                            const ev = e as { target: { state: string; scriptURL: string } };
                            console.log(
                                `${page_key} statechange ${ev.target.scriptURL}, current ${ev.target.state}`
                            );
                        });
                    }
                }
            }
        }
    })();
}

async function writeAndSync(file: string, content: string) {
    // libfaketime re-reads FAKETIME_TIMESTAMP_FILE on every clock syscall (FAKETIME_NO_CACHE=1).
    // writeFileSync does open(O_TRUNC)+write, leaving the file 0 bytes between the two syscalls;
    // a concurrent reader sees empty content, fails to parse, and crashes Chromium. Write to a
    // sibling and rename for atomicity on the same filesystem.
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, content, { flush: true });
    fs.renameSync(tmp, file);
}

async function swHelper(
    {
        request,
        page,
        context,
        browser,
        baseURL,
        browserName,
    }: {
        request: APIRequestContext;
        context: BrowserContext;
        page: Page;
        browser: Browser;
        baseURL?: string;
        browserName: 'chromium' | 'firefox' | 'webkit';
    },
    use: (arg0: SWHelper) => Promise<void>,
    testInfo: TestInfo
) {
    const { fakeTimeFile, isValidFakeTimeLib } = browser;
    const shortTestId = testInfo.testId.slice(-5);
    const swList = [];
    const resolvers = [];
    const messageResolvers = [];
    // Running log of every SW console message the observer delivers across
    // all SWs in this test's context. Used by swHelper.getServiceWorkerMessages
    // so tests can snapshot before/after an action and diff. Kept per-test
    // (swHelper is test-scoped) so no cross-test bleed.
    const swMessageLog: Array<{ swUrl: string; text: string; type: string; at: number }> = [];

    let consoleLogDebug = false;
    // Custom HTTP headers injected into all requests to control server-side versioning and test identification
    let testParametersCache: ServerTestParameters = {};
    const urlToSw = new Map<string, ServiceWorkerWithClose>();
    const swObserver: SwObserver = await createSwObserver({
        context,
        browserName: browserName as 'chromium' | 'firefox' | 'webkit',
        firefoxRdpSocketPath:
            browserName === 'firefox' ? firefoxRdpSocketPath(testInfo.workerIndex) : undefined,
    });
    swObserver.on('serviceworker', (observed: ObservedServiceWorker) => {
        if (urlToSw.has(observed.url())) return;
        const sw: ServiceWorkerWithClose = {
            url: () => observed.url(),
            closed: false,
            waitUntilClosed: async (timeout = 30000) => {
                if (sw.closed) return sw;
                await observed.waitForClose(timeout);
                sw.closed = true;
                return sw;
            },
        };
        urlToSw.set(observed.url(), sw);
        swList.push(sw);
        for (const r of resolvers) {
            if (!r.done && swList.length >= r.desiredLength) {
                r.done = true;
                r.resolve([...swList]);
            }
        }
        observed.on('close', () => {
            sw.closed = true;
        });
        observed.on('console', (msg) => {
            swMessageLog.push({
                swUrl: observed.url(),
                text: msg.text(),
                type: msg.type(),
                at: Date.now(),
            });
            for (const r of messageResolvers) {
                if (!r.done && msg.text().includes(r.msg)) {
                    r.done = true;
                    // Preserve the historical shape of waitForServiceWorkerMessage's
                    // resolved value. Callers only use msg.text() in-tree (grep
                    // confirmed) so these shims cover every known usage.
                    r.resolve({
                        worker: {
                            url: () => observed.url(),
                        } as unknown as Worker,
                        msg: {
                            text: () => msg.text(),
                            type: () => msg.type(),
                        } as unknown as ConsoleMessage,
                    });
                }
            }
        });
    });
    const swHelper: SWHelper = {
        shortTestId,
        newPage: async (pageName?: string) => {
            const pagePromise = context.waitForEvent('page');
            const page = await context.newPage();
            await pagePromise;
            if (!pageName) {
                pageName = 'unnamed-' + Math.random().toString(36).substring(2);
            }
            await page.addInitScript((pageName) => {
                window.pageId = pageName;
            }, pageName);
            return page;
        },
        storageGet: async (onPage: Page, key: string): Promise<string> => {
            return await onPage.evaluate(async (key) => {
                return await new Promise((resolve, reject) => {
                    const dbRequest = indexedDB.open('AppSecurity', 1);
                    dbRequest.onerror = () => reject(dbRequest.error);
                    dbRequest.onsuccess = () => {
                        const db = dbRequest.result;
                        const transaction = db.transaction(['data'], 'readonly');
                        const request: IDBRequest<string> = transaction
                            .objectStore('data')
                            .get(key);
                        request.onerror = () => reject(request.error);
                        request.onsuccess = () => resolve(request.result);
                    };
                });
            }, key);
        },
        consoleLogRegistration: (registration: ServiceWorkerRegistration) => {
            console.log(
                `[SW-STATE] Waiting for service worker activation...`,
                'installing',
                registration.installing ? registration.installing.scriptURL : ' is null',
                'waiting',
                registration.waiting ? registration.waiting.scriptURL : ' is null',
                'active',
                registration.active ? registration.active.scriptURL : ' is null'
            );
        },
        sendHardReload: async (onPage: Page = page) => {
            // Cross-browser CACHE-BYPASS reload. NOT equivalent to the UI
            // Ctrl-F5 / Shift-Refresh.
            //
            // Both branches bypass HTTP cache but NOT the Service Worker:
            // the SW's fetch handler still runs for the top-level nav.
            // Confirmed empirically by sw-hard-reload-verification-bypass
            // (now removed) — a test that intercepted the nav body and
            // observed the SW catching the tampering on both engines. The
            // only way to get true SW bypass is Chromium's
            // Network.setBypassServiceWorker (persistent toggle) or
            // OS-level keystrokes on a headed browser. Neither is wired in.
            //
            //   - Chromium: CDP Page.reload({ ignoreCache: true }) — bypass
            //     HTTP cache, keep SW.
            //   - Firefox:  RDP windowGlobalTarget.reload({ options:
            //     { force: true } }) — LOAD_FLAGS_BYPASS_CACHE |
            //     LOAD_FLAGS_BYPASS_PROXY, keep SW. Extra `options` keys
            //     (bypassServiceWorker, etc.) are silently dropped.
            //
            // The `after force reload (Ctrl-F5)` test.fixme in
            // sw-force-reload.spec.ts:51 is the honest record of the SW
            // bypass gap. Everything else in the suite uses this helper
            // only for "trigger a reload with fresh bytes", which both
            // branches deliver.
            //
            // Both engines' ack resolves on reload INITIATION. Callers
            // that need completion should chain page.waitForLoadState.
            if (browserName === 'firefox') {
                await hardReloadFirefoxPage(
                    firefoxRdpSocketPath(testInfo.workerIndex),
                    onPage.url()
                );
                return;
            }
            const client = await onPage.context().newCDPSession(onPage);
            await client.send('Page.reload', { ignoreCache: true });
            await client.detach();
        },
        waitForServiceWorkers: async (desiredLength: number): Promise<ServiceWorkerWithClose[]> => {
            if (swList.length >= desiredLength) {
                return Promise.resolve([...swList]);
            }
            return new Promise((resolve, reject) =>
                resolvers.push({ desiredLength, resolve, reject })
            );
        },
        getServiceWorkers: () => [...swList],
        getServiceWorkerMessages: () => swMessageLog.map((m) => ({ ...m })),
        waitForServiceWorkerMessage: async (
            msg: string
        ): Promise<{ worker: Worker; msg: ConsoleMessage }> => {
            return new Promise((resolve, reject) =>
                messageResolvers.push({ msg, resolve, reject })
            );
        },
        waitForServiceWorkerActivation: async (onPage: Page = page): Promise<string> => {
            // Verifies that a service worker is installed and reaches the 'activated' state.
            // This requires evaluating code within the page context since Playwright's context.waitForEvent('serviceworker')
            // only detects when the service worker is loaded, not when it becomes active.
            return await onPage.evaluate(async () => {
                const registration = await navigator.serviceWorker.ready;
                // swHelper.consoleLogRegistration(registration);

                // The 'controllerchange' event fires when the service worker is 'activating',
                // so waiting for it is insufficient to confirm the 'activated' state.
                // Similarly, 'statechange' events may not fire reliably in all scenarios.
                // Therefore, we poll the state until it reaches 'activated'.
                let serviceWorker = registration.active;
                while (serviceWorker.state !== 'activated') {
                    await new Promise((resolve) => setTimeout(resolve, 200));
                    serviceWorker = registration.active;
                }
                return serviceWorker.scriptURL;
            });
        },
        interceptAndModifyPageContent: async (
            pattern: string | InterceptPattern | InterceptPattern[],
            formula?: string,
            args?: string
        ) => {
            const intercept: InterceptPattern | InterceptPattern[] =
                typeof pattern === 'string'
                    ? ({ pattern, formula, args } as InterceptPattern)
                    : pattern;
            await swHelper.setServerTestParameters({ intercept });
        },
        clearIntercept: async () => {
            await swHelper.setServerTestParameters({ intercept: [] });
        },
        playwrightDebug: (onPage = page) => {
            const DEBUG_KEY = '------->';
            const SCRIPT_DEBUG_KEY = 'script debug --->';

            function log(...args: unknown[]) {
                console.log(shortTestId, DEBUG_KEY, ...args);
            }

            context.on('request', (r) => log('Request intercepted', ...formatRequestLogMessage(r)));
            swObserver.on('serviceworker', (observed) => {
                log(`SW detected: ${observed.url()}`);
                log(
                    'current service workers',
                    swObserver.serviceWorkers().map((sw) => sw.url())
                );
            });
            context.on('page', (p) => {
                log(`page detected ${p.url()}`);
            });
            onPage.on('console', (msg: ConsoleMessage) => {
                const t = msg.text();
                if (!consoleLogDebug && t.startsWith(SCRIPT_DEBUG_KEY)) {
                    log(t.substring(SCRIPT_DEBUG_KEY.length).trim());
                }
            });
            // This runs too early, and we don't get any registration in the initial page, so we also call it on serviceworker
            context.addInitScript(initScript, { page_key: SCRIPT_DEBUG_KEY, sw_url: '' });
            onPage.on('framenavigated', (data) => {
                log('framenavigated', data.page().url());
            });
            log('current page', onPage.url());
        },
        consoleLogDebug: (onPage = page) => {
            consoleLogDebug = true;
            onPage.on('console', (msg: ConsoleMessage) => {
                console.log(shortTestId, msg);
            });
            swObserver.on('serviceworker', (observed) => {
                observed.on('console', (msg) => {
                    console.log(shortTestId, `---> SW ${msg.type()}:`, msg.text());
                });
            });
        },
        requestDebug: async (onPage: Page = page) => {
            const client = await onPage.context().newCDPSession(onPage);
            await client.send('Network.enable');
            client.on('Network.responseReceived', (params) => {
                console.log({
                    url: params.response.url,
                    fromDiskCache: params.response.fromDiskCache,
                    fromPrefetchCache: params.response.fromPrefetchCache,
                    fromEarlyHints: params.response.fromEarlyHints,
                    requestTime: new Date(params.response.responseTime).toISOString(),
                    headers: params.response.headers,
                });
            });
        },
        setFakeTime: async (time: string) => {
            if (!fakeTimeFile) {
                throw new Error('[SWFakeTimeHelper] fake time file not configured');
            }
            // Validate libfaketime format: absolute (YYYY-MM-DD [hh:mm:ss]) or relative (+/-Nd, +/-Nh, +/-Nm, +/-Ns, @TIMESTAMP)
            const absoluteDateRegex = /^\d{4}-\d{2}-\d{2}(\s\d{2}:\d{2}:\d{2})?$/;
            const relativeRegex = /^[+-]\d+([.,]\d+)?[dhms]?(\s+x\d+(\.\d+)?)?$/;
            const timestampRegex = /^@\d+(\.\d+)?$/;

            if (
                !absoluteDateRegex.test(time) &&
                !relativeRegex.test(time) &&
                !timestampRegex.test(time)
            ) {
                throw new Error(
                    `[SWFakeTimeHelper] Invalid fake time format: "${time}". ` +
                        `Expected formats: YYYY-MM-DD [hh:mm:ss], +/-Nd/h/m/s [xSPEED], or @TIMESTAMP`
                );
            }
            await writeAndSync(fakeTimeFile, time);
        },
        async setVersion(version: string, projectName: string) {
            await swHelper.setServerTestParameters({
                appName: projectName || projectToAppName(testInfo.project.name),
                appVersion: version || 'latest',
            });
        },
        setServerTestParameters: async (testParameters?: ServerTestParameters) => {
            testParametersCache = { ...testParametersCache, ...testParameters };
            const u = new URL(baseURL ?? 'http://localhost');
            u.pathname = '/api/test-config';
            if (testParameters?.port) {
                const basePort = parseInt(new URL(baseURL ?? 'http://localhost:3333').port) || 3333;
                const minPort = basePort + (testInfo.config.workers ?? 1);
                if (testParameters.port <= minPort) {
                    throw new Error(
                        `setServerTestParameters: port ${testParameters.port} must be > ${minPort} to avoid clobbering per-worker server state`
                    );
                }
                u.port = String(testParameters.port);
            }
            await request.post(u.toString(), {
                data: {
                    testId: testInfo.testId,
                    testTitle: testInfo.title,
                    appName: projectToAppName(testInfo.project.name),
                    appVersion: 'latest',
                    ...testParametersCache,
                },
            });
        },
        clearServerTestParameters: async (port: number) => {
            const basePort = parseInt(new URL(baseURL ?? 'http://localhost:3333').port) || 3333;
            const minPort = basePort + (testInfo.config.workers ?? 1);
            if (port <= minPort) {
                throw new Error(
                    `clearServerTestParameters: port ${port} must be > ${minPort} to avoid clobbering per-worker server state`
                );
            }
            const u = new URL(baseURL ?? 'http://localhost');
            u.pathname = '/api/test-clear';
            u.port = String(port);
            await request.delete(u.toString());
        },
        getServerResponses: async () => {
            const res = await request.get('/api/test-responses');
            return await res.json();
        },
        killAllServiceWorkers: async (page: Page) => {
            type Version = { versionId: string; runningStatus: string };
            const cdp = await page.context().newCDPSession(page);
            const pending = new Set<string>();
            let sawSnapshot = false;

            const done = new Promise<void>((resolve) => {
                cdp.on('ServiceWorker.workerVersionUpdated', (data) => {
                    const { versions }: { versions: Version[] } = data;
                    for (const v of versions) {
                        if (v.runningStatus === 'running' && !pending.has(v.versionId)) {
                            pending.add(v.versionId);
                            cdp.send('ServiceWorker.stopWorker', { versionId: v.versionId });
                        }
                        if (v.runningStatus === 'stopped') {
                            pending.delete(v.versionId);
                        }
                    }
                    sawSnapshot = true;
                    if (pending.size === 0) {
                        resolve();
                    }
                });
            });

            await cdp.send('ServiceWorker.enable');
            await done;
            await cdp.detach();

            if (!sawSnapshot) {
                throw new Error('killAllServiceWorkers: no workerVersionUpdated event received');
            }
        },
    };

    if (testInfo.project.name.startsWith('fake-time') && !isValidFakeTimeLib) {
        test.skip(true, `skipping the test fake time library libFakeTime not found`);
    }
    if (fakeTimeFile) {
        // Set current time
        await writeAndSync(fakeTimeFile, '+0');
    }
    // We don't use playwrite route interception because:
    // Playwright disables the cache when we use context.route, see:https://github.com/microsoft/playwright/issues/7220
    // https://developer.chrome.com/docs/devtools/overrides: "Cache is disabled when Local overrides are enabled."
    await swHelper.setServerTestParameters();
    await use(swHelper);
    await request.delete('/api/test-clear');
    await swObserver.stop();

    // Teardown logic, resolve all my promises just in case.
    for (const r of resolvers) {
        if (!r.done) {
            r.reject(new Error('Test was aborted'));
        }
    }
    for (const r of messageResolvers) {
        if (!r.done) {
            r.resolve(new Error('Test was aborted'));
        }
    }
}

// Extend the base test with custom fixtures for Service Worker testing.
// This creates an enhanced test object that includes:
// - swHelper: A fixture providing utility methods for interacting with Service Workers in tests
// - browser: A worker-scoped fixture that configures libfaketime for time manipulation in tests
//
// The test object can be imported and used in test files to access these fixtures automatically.
// Example: import { test, expect } from './sw-fixtures';
export const test = base.extend<SWFixtures, { browser: Browser }>({
    // Define the fixture
    swHelper: [swHelper, { scope: 'test', auto: true }],
    baseURL: async ({ baseURL }, use, testInfo) => {
        const newBaseUrl = new URL(baseURL);
        // To use the hostname, we must switch to ssl, and for that we need a valid
        // certificate (ignoreHTTPSErrors doesn't work with service workers and importScripts)
        // ret.hostname = `playwright_test_${testInfo.testId}`;
        newBaseUrl.port = (parseInt(newBaseUrl.port) + testInfo.workerIndex).toString();
        // This overrides the baseURL for all tests using this fixture
        await use(newBaseUrl.toString());
    },
    browser: [
        async ({ playwright, browserName, launchOptions }, use, workerInfo) => {
            const launchOptionsEnv = launchOptions && launchOptions.env;

            const fakeTimeLib = launchOptionsEnv && launchOptionsEnv.LD_PRELOAD;
            const isValidFakeTimeLib =
                fakeTimeLib && fs.existsSync(fakeTimeLib) && fs.statSync(fakeTimeLib).isFile();

            const fakeTimeFile = launchOptionsEnv && launchOptionsEnv.FAKETIME_TIMESTAMP_FILE;
            if (fakeTimeFile) {
                await writeAndSync(fakeTimeFile, '+0');
            }

            // Firefox: enable Mozilla Remote Debugging Protocol on a per-worker Unix
            // socket. sw-detection.ts's FirefoxSwObserver connects to this socket
            // to observe SW lifecycle events and capture SW console.log output.
            // Prefs are the minimum DevTools requires to accept a non-local client
            // (browser.jar / devtools-startup.sys.mjs). Tested against Firefox 150.
            const rdpArgs: string[] = [];
            const rdpPrefs: Record<string, boolean> = {};
            if (browserName === 'firefox') {
                const sockPath = firefoxRdpSocketPath(workerInfo.workerIndex);
                try {
                    fs.rmSync(sockPath, { force: true });
                } catch {
                    /* no stale socket; fine */
                }
                rdpArgs.push(`--start-debugger-server=${sockPath}`);
                Object.assign(rdpPrefs, FIREFOX_RDP_PREFS);
            }

            // Forward launchOptions so `test.use({ launchOptions: { env, slowMo, ... } })`
            // actually reaches the browser. Previously only `args` and `firefoxUserPrefs`
            // (our RDP wiring) were passed, silently dropping env vars like LANG/LANGUAGE
            // that Firefox relies on for UI locale — see sw-messages.spec.ts:70.
            // `args` and `firefoxUserPrefs` merge rather than replace so RDP additions stick.
            const browser = await playwright[browserName].launch({
                ...launchOptions,
                args: [...(launchOptions?.args ?? []), ...rdpArgs],
                firefoxUserPrefs: {
                    ...(launchOptions?.firefoxUserPrefs as Record<string, unknown> | undefined),
                    ...rdpPrefs,
                },
            });
            await use(
                Object.assign(browser, {
                    fakeTimeFile,
                    isValidFakeTimeLib,
                })
            );
            await browser.close();

            if (fakeTimeFile) {
                fs.rmSync(fakeTimeFile, { force: true });
            }
            if (browserName === 'firefox') {
                try {
                    fs.rmSync(firefoxRdpSocketPath(workerInfo.workerIndex), { force: true });
                } catch {
                    /* fine */
                }
            }
        },
        { scope: 'worker', timeout: 120_000 },
    ],
});

// Re-export built-in expect
export { expect } from '@playwright/test';

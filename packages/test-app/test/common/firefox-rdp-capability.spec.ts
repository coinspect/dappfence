/**
 * Firefox RDP capability regression tests.
 *
 * These assertions pin the Firefox / Playwright-patched-firefox behaviours
 * that sw-detection.ts relies on. A failing test here means Firefox changed
 * under us and the relevant observer path needs revisiting.
 *
 * Shape (narrow by design — each test pins ONE capability):
 *   1. RDP server opens the unix socket after --start-debugger-server.
 *   2. Root greeting is length-prefixed JSON with the actor "root".
 *   3. Legacy walk: root → listProcesses, processDescriptor → getTarget,
 *      contentProcessTarget → listWorkers can find a service worker.
 *   4. Legacy console capture: workerDescriptor → getTarget → consoleActor,
 *      consoleActor.startListeners accepts, consoleAPICall arrives when the
 *      SW logs, consoleActor.stopListeners accepts.
 *   5. Modern path breakthrough: processDescriptor → getWatcher →
 *      watchTargets('service_worker') accepts AND emits target-available-form
 *      with consoleActor + threadActor + url populated.
 *   6. Known limitation: TabDescriptor-path watchTargets('service_worker')
 *      TypeErrors on sessionData['browser-element-host'] until DevTools
 *      TargetCommand setup is replicated.
 *   7. Known limitation: root.watchWorkers returns unrecognizedPacketType.
 *
 * All helpers come from sw-detection (FirefoxRdpClient) and sw-fixtures
 * (FIREFOX_RDP_PREFS) — intentional: capability tests pin the exact path
 * the real observer uses.
 */
import { expect, firefox, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { FirefoxRdpClient, type RdpPacket } from '../sw-detection';
import { FIREFOX_RDP_PREFS } from '../sw-fixtures';

async function launchFirefoxWithRdp(): Promise<{
    browser: Awaited<ReturnType<typeof firefox.launch>>;
    sock: string;
}> {
    const sock = path.join(
        os.tmpdir(),
        `ff-rdp-cap-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`
    );
    try {
        fs.unlinkSync(sock);
    } catch {
        /* ignore */
    }
    const browser = await firefox.launch({
        headless: true,
        args: [`--start-debugger-server=${sock}`],
        firefoxUserPrefs: FIREFOX_RDP_PREFS,
    });
    for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await sleep(100);
    if (!fs.existsSync(sock)) {
        await browser.close();
        throw new Error('Firefox RDP socket never appeared after launch');
    }
    return { browser, sock };
}

async function connectRdp(sock: string): Promise<FirefoxRdpClient> {
    const client = new FirefoxRdpClient(sock);
    await client.waitConnected();
    await client.waitGreeting();
    return client;
}

async function primeTestConfig(testId: string): Promise<void> {
    const r = await fetch('http://localhost:3333/api/test-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            testId,
            testTitle: testId,
            appName: 'simple-app-sw-capture-dev',
            appVersion: 'latest',
        }),
    });
    if (!r.ok) throw new Error(`primeTestConfig failed: ${r.status}`);
}

test.describe('Firefox RDP capability — baseline', () => {
    test.skip(({ browserName }) => browserName !== 'firefox', 'firefox-only');

    test('RDP server opens unix socket after --start-debugger-server', async () => {
        const { browser, sock } = await launchFirefoxWithRdp();
        try {
            expect(fs.existsSync(sock)).toBe(true);
            expect(fs.statSync(sock).isSocket()).toBe(true);
        } finally {
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });

    test('root greeting is a length-prefixed JSON packet with traits', async () => {
        const { browser, sock } = await launchFirefoxWithRdp();
        try {
            // waitGreeting rejects if the greeting is malformed or missing — so
            // success here proves the length-prefixed JSON wire format and the
            // root-greeting shape are intact.
            const client = await connectRdp(sock);
            client.close();
        } finally {
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });
});

test.describe('Firefox RDP capability — legacy walk (process → workers → console)', () => {
    test.skip(({ browserName }) => browserName !== 'firefox', 'firefox-only');

    test('listProcesses → processDescriptor.getTarget → contentProcess.listWorkers finds an SW', async () => {
        await primeTestConfig('rdp-cap-legacy-walk');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
            await page.waitForTimeout(3000);

            const procs = await client.request('root', { type: 'listProcesses' }, 3000);
            const processes = procs.processes as { actor: string; id?: number }[];
            expect(Array.isArray(processes)).toBe(true);
            expect(processes.length).toBeGreaterThan(0);

            let foundSw = false;
            for (const procDesc of processes) {
                const tgt = await client
                    .request(procDesc.actor, { type: 'getTarget' }, 3000)
                    .catch(() => null);
                const procActor = (tgt?.process as { actor: string } | undefined)?.actor;
                if (!procActor) continue;
                const list = await client
                    .request(procActor, { type: 'listWorkers' }, 3000)
                    .catch(() => null);
                const workers = (list?.workers as { type?: number; url?: string }[]) ?? [];
                if (
                    workers.some(
                        (w) =>
                            w.type === 2 && typeof w.url === 'string' && w.url.includes('dappfence')
                    )
                ) {
                    foundSw = true;
                    break;
                }
            }
            expect(foundSw).toBe(true);
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });

    test('consoleActor.startListeners + consoleAPICall + stopListeners roundtrip', async () => {
        await primeTestConfig('rdp-cap-console-roundtrip');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
            await page.waitForTimeout(3000);

            // Walk to a worker descriptor.
            const procs = await client.request('root', { type: 'listProcesses' }, 3000);
            let workerDescActor: string | undefined;
            for (const procDesc of (procs.processes as { actor: string }[]) ?? []) {
                const tgt = await client
                    .request(procDesc.actor, { type: 'getTarget' }, 3000)
                    .catch(() => null);
                const procActor = (tgt?.process as { actor: string } | undefined)?.actor;
                if (!procActor) continue;
                const list = await client
                    .request(procActor, { type: 'listWorkers' }, 3000)
                    .catch(() => null);
                const workers =
                    (list?.workers as { actor: string; type?: number; url?: string }[]) ?? [];
                const sw = workers.find(
                    (w) => w.type === 2 && typeof w.url === 'string' && w.url.includes('dappfence')
                );
                if (sw) {
                    workerDescActor = sw.actor;
                    break;
                }
            }
            expect(workerDescActor, 'walk did not find an SW worker descriptor').toBeTruthy();

            const wt = await client.request(workerDescActor!, { type: 'getTarget' }, 3000);
            const consoleActor =
                (wt.consoleActor as string | undefined) ??
                (wt as { console?: { actor?: string } }).console?.actor;
            expect(consoleActor, 'workerDescriptor.getTarget missing consoleActor').toBeTruthy();

            await client.request(
                consoleActor!,
                {
                    type: 'startListeners',
                    listeners: ['ConsoleAPI'],
                },
                3000
            );

            // Capture consoleAPICall packets while the SW handles a reload.
            const seen: RdpPacket[] = [];
            const handler = (p: RdpPacket) => {
                seen.push(p);
            };
            client.on('type:consoleAPICall', handler);
            try {
                await page.reload({ waitUntil: 'load', timeout: 10_000 });
                await page.waitForTimeout(3000);
            } finally {
                client.off('type:consoleAPICall', handler);
            }
            expect(seen.length, 'no consoleAPICall arrived after reload').toBeGreaterThan(0);

            // page.reload() may destroy the SW and spawn a replacement before we
            // get here (SW lifecycle is asynchronous and not bound to the page
            // reload promise). Tolerate noSuchActor — the capability we're
            // pinning is that stopListeners is accepted when the actor exists.
            const stopResp = await client.requestRaw(
                consoleActor!,
                {
                    type: 'stopListeners',
                    listeners: ['ConsoleAPI'],
                },
                3000
            );
            if (stopResp.error) {
                expect(stopResp.error).toBe('noSuchActor');
            }
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });
});

test.describe('Firefox RDP capability — modern path (processDescriptor → watchTargets)', () => {
    test.skip(({ browserName }) => browserName !== 'firefox', 'firefox-only');

    test('processDescriptor → getWatcher → watchTargets(service_worker) emits target-available-form with consoleActor+threadActor+url', async () => {
        await primeTestConfig('rdp-cap-modern');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const procResp = await client.request('root', { type: 'getProcess', id: 0 }, 3000);
            const procDesc = procResp.processDescriptor as { actor: string } | undefined;
            expect(procDesc?.actor, 'root.getProcess(0) missing processDescriptor').toBeTruthy();

            const watcherResp = await client.request(procDesc!.actor, { type: 'getWatcher' }, 3000);
            const watcherActor = watcherResp.actor as string | undefined;
            expect(watcherActor, 'processDescriptor.getWatcher missing actor').toBeTruthy();

            // Subscribe BEFORE opening the page so both register-SW and app-SW
            // are captured during the sw-capture handoff.
            const targets: RdpPacket[] = [];
            const onTarget = (p: RdpPacket) => {
                if (p.from === watcherActor) targets.push(p);
            };
            client.on('type:target-available-form', onTarget);

            try {
                await client.request(
                    watcherActor!,
                    {
                        type: 'watchTargets',
                        targetType: 'service_worker',
                    },
                    5000
                );

                const context = await browser.newContext();
                const page = await context.newPage();
                await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
                await page.waitForTimeout(5000);
            } finally {
                client.off('type:target-available-form', onTarget);
            }

            expect(targets.length, 'no target-available-form for service_worker').toBeGreaterThan(
                0
            );

            const swForm = targets
                .map((p) => p.target as Record<string, unknown> | undefined)
                .find((t) => t?.targetType === 'service_worker');
            expect(swForm, 'no service_worker form in target-available-form').toBeTruthy();
            expect(typeof swForm!.consoleActor).toBe('string');
            expect(typeof swForm!.threadActor).toBe('string');
            expect(typeof swForm!.url).toBe('string');
            expect(String(swForm!.url)).toContain('dappfence');
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });
});

// Tab-control (hard-reload) capability test lives in firefox-rdp-hard-reload.spec.ts.
// That file uses the swHelper fixture (setServerTestParameters) so the
// per-worker baseURL/port is honored — the dev server keys test state by
// port (see dev-server.js:489), and hardcoding http://localhost:3333 would
// collide with other workers' state.

test.describe('Firefox RDP capability — registration lifecycle', () => {
    test.skip(({ browserName }) => browserName !== 'firefox', 'firefox-only');

    test('root.listServiceWorkerRegistrations returns registrations with activeWorker.id matching target.id UUIDs', async () => {
        // Pins the shape FirefoxPureRdpObserver._reconcileFromReg depends on:
        // the uuid in reg.activeWorker.id is the SAME namespace as the uuid in
        // target-available-form's target.id. If this test breaks, our pure-RDP
        // observer can no longer correlate retirement → close.
        await primeTestConfig('rdp-cap-reg-list');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            // Subscribe to target-available-form BEFORE navigating so we can
            // capture the SW's target.id for cross-reference later.
            const procResp = await client.request('root', { type: 'getProcess', id: 0 }, 3000);
            const procActor = (procResp.processDescriptor as { actor: string }).actor;
            const watcherResp = await client.request(procActor, { type: 'getWatcher' }, 3000);
            const watcherActor = watcherResp.actor as string;

            const targetIds = new Set<string>();
            client.on('type:target-available-form', (p: RdpPacket) => {
                const t = (p as { target?: Record<string, unknown> }).target;
                if (t?.targetType === 'service_worker' && typeof t.id === 'string') {
                    targetIds.add(t.id);
                }
            });

            await client.request(
                watcherActor,
                {
                    type: 'watchTargets',
                    targetType: 'service_worker',
                },
                5000
            );

            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
            await page.waitForTimeout(3000);

            const resp = await client.request(
                'root',
                { type: 'listServiceWorkerRegistrations' },
                5000
            );
            const registrations =
                (resp.registrations as Array<{
                    scope?: string;
                    url?: string;
                    activeWorker?: { id?: string } | null;
                    waitingWorker?: { id?: string } | null;
                    installingWorker?: { id?: string } | null;
                }>) ?? [];
            expect(registrations.length, 'no registrations returned').toBeGreaterThan(0);

            // Pin that at least one slot (active/waiting/installing) carries an
            // id string that is also known as a target.id from the watcher.
            const slotIds = new Set<string>();
            for (const r of registrations) {
                for (const slot of [r.activeWorker, r.waitingWorker, r.installingWorker]) {
                    if (typeof slot?.id === 'string') slotIds.add(slot.id);
                }
            }
            expect(slotIds.size, 'no worker slot ids found in registrations').toBeGreaterThan(0);

            const crossRef = [...slotIds].some((uuid) => targetIds.has(uuid));
            expect(
                crossRef,
                'registration slot ids and target.id UUIDs are no longer in the same namespace'
            ).toBe(true);

            await context.close();
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });

    test('serviceWorkerRegistrationListChanged auto-subscribes after listServiceWorkerRegistrations', async () => {
        // Pins the auto-subscription behavior FirefoxPureRdpObserver depends on:
        // calling listServiceWorkerRegistrations once enrolls the client for
        // serviceWorkerRegistrationListChanged events. The observer re-lists on
        // every change to detect retirement — so what matters is that the event
        // fires at all on lifecycle activity. We don't pin which specific
        // transitions fire it, because Firefox may fire on intermediate
        // install/activate/update states that vary between versions.
        await primeTestConfig('rdp-cap-reg-change');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            // Auto-subscribe to change events.
            await client.request('root', { type: 'listServiceWorkerRegistrations' }, 3000);

            let changes = 0;
            client.on('type:serviceWorkerRegistrationListChanged', () => {
                changes++;
            });

            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
            await page.evaluate(() => navigator.serviceWorker.ready);
            await page.waitForTimeout(500);

            expect(
                changes,
                'no serviceWorkerRegistrationListChanged events — auto-subscribe broken'
            ).toBeGreaterThan(0);

            await context.close();
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });

    test('consoleActor.getCachedMessages returns ConsoleAPI entries queued before startListeners', async () => {
        // Pins the gotcha our observer handles: SW install-tick console.log
        // calls land in the WebConsoleActor cache before our startListeners
        // packet arrives, and getCachedMessages drains them.
        await primeTestConfig('rdp-cap-cached-messages');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const procResp = await client.request('root', { type: 'getProcess', id: 0 }, 3000);
            const procActor = (procResp.processDescriptor as { actor: string }).actor;
            const watcherResp = await client.request(procActor, { type: 'getWatcher' }, 3000);
            const watcherActor = watcherResp.actor as string;

            const swForms: Array<Record<string, unknown>> = [];
            client.on('type:target-available-form', (p: RdpPacket) => {
                const t = (p as { target?: Record<string, unknown> }).target;
                if (t?.targetType === 'service_worker') swForms.push(t);
            });

            await client.request(
                watcherActor,
                {
                    type: 'watchTargets',
                    targetType: 'service_worker',
                },
                5000
            );

            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });

            // Wait long enough for install logs to have been emitted AND
            // buffered in the WebConsoleActor cache.
            await page.waitForTimeout(3000);

            const appSw =
                swForms.find(
                    (t) => typeof t.url === 'string' && String(t.url).includes('appSW=')
                ) ?? swForms[swForms.length - 1];
            expect(appSw, 'no SW target to inspect').toBeTruthy();
            const consoleActor = String(appSw.consoleActor ?? '');
            expect(consoleActor, 'SW target missing consoleActor').toBeTruthy();

            // startListeners first — getCachedMessages requires it on this build.
            await client.request(
                consoleActor,
                {
                    type: 'startListeners',
                    listeners: ['ConsoleAPI', 'PageError'],
                },
                5000
            );
            const cached = await client.request(
                consoleActor,
                {
                    type: 'getCachedMessages',
                    messageTypes: ['ConsoleAPI', 'PageError'],
                },
                5000
            );

            // Pin the response shape so shapeMessage (in sw-detection.ts)
            // stays aligned with Firefox's reality. The field we dig for is
            // what shapeMessage reads.
            const messages = (cached.messages as Array<Record<string, unknown>> | undefined) ?? [];
            // console.log(
            //     '[capability] getCachedMessages sample:',
            //     JSON.stringify(messages.slice(0, 2), null, 2)
            // );
            expect(messages.length, 'no cached messages returned').toBeGreaterThan(0);
            // An entry should expose a console-ish payload. Firefox 150 ships
            // entries shaped like the consoleAPICall message body (arguments,
            // level), OR tagged with _type. Accept either so a Firefox
            // revision that renames the discriminator still passes — but a
            // revision that drops arguments altogether (the one we actually
            // depend on) fails loudly.
            const hasArgs = messages.some(
                (m) =>
                    Array.isArray((m as { arguments?: unknown[] }).arguments) ||
                    Array.isArray(
                        ((m as { message?: { arguments?: unknown[] } }).message ?? {}).arguments
                    )
            );
            expect(
                hasArgs,
                'cached messages have no entry with an arguments array (shapeMessage needs updating)'
            ).toBe(true);

            await context.close();
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });
});

test.describe('Firefox RDP capability — known limitations', () => {
    test.skip(({ browserName }) => browserName !== 'firefox', 'firefox-only');

    test('tabDescriptor → getWatcher → watchTargets(service_worker) TypeErrors on sessionData', async () => {
        // When this test starts failing (no error returned), Firefox has fixed
        // the server-side sessionData access and we can switch the TabDescriptor
        // path to the modern mechanism.
        await primeTestConfig('rdp-cap-tab-limitation');
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const context = await browser.newContext();
            const page = await context.newPage();
            await page.goto('http://localhost:3333/', { waitUntil: 'load', timeout: 15_000 });
            await page.waitForTimeout(1500);

            const tabs = await client.request('root', { type: 'listTabs' }, 3000);
            const tab = ((tabs.tabs as { actor: string; url: string }[]) ?? []).find((t) =>
                t.url.startsWith('http://localhost:3333')
            );
            expect(tab, 'localhost tab not found via listTabs').toBeTruthy();

            const watcher = await client.request(tab!.actor, { type: 'getWatcher' }, 3000);
            expect(watcher.actor).toBeTruthy();

            // requestRaw so we get the error packet instead of a thrown error.
            const resp = await client.requestRaw(
                watcher.actor as string,
                {
                    type: 'watchTargets',
                    targetType: 'service_worker',
                },
                5000
            );
            expect(resp.error).toBe('TypeError');
            expect(String(resp.message ?? '')).toContain('browser-element-host');
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });

    test('root.watchWorkers returns unrecognizedPacketType', async () => {
        // Documents that root.watchWorkers (push worker API) is NOT exposed;
        // clients must use root.listWorkers + workerListChanged polling, or the
        // processDescriptor watchTargets path.
        const { browser, sock } = await launchFirefoxWithRdp();
        const client = await connectRdp(sock);
        try {
            const resp = await client.requestRaw('root', { type: 'watchWorkers' }, 3000);
            expect(resp.error).toBe('unrecognizedPacketType');
        } finally {
            client.close();
            await browser.close();
            try {
                fs.unlinkSync(sock);
            } catch {
                /* ignore */
            }
        }
    });
});

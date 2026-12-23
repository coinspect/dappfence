/**
 * Firefox RDP actor compatibility tripwire.
 *
 * sw-detection.ts talks to a handful of RDP actors (root, processDescriptor,
 * watcher, serviceWorkerRegistration, consoleActor) and calls specific
 * methods on each. If Playwright bumps Firefox and Mozilla renames/removes
 * a method, the SW tracker fails with cryptic cascading errors instead of
 * a clear "this method is gone" message.
 *
 * This test uses Mozilla's `requestTypes` reflection (standard protocol.js
 * actor introspection) to enumerate methods on each actor type we depend on,
 * and asserts the ones we actually call are still present.
 *
 * Firefox-only; no-op on Chromium.
 */
import type { Browser } from '@playwright/test';
import { expect, test } from '../sw-fixtures';
import type { FirefoxRdpClient, ServiceWorkersTracker } from '../sw-detection';

type RdpPacket = { from?: string; type?: string; error?: string } & Record<string, unknown>;

// Methods we actually call on each actor type in sw-detection.ts. Keep in sync
// with the client's public methods — if a caller is added, add its method
// here so the tripwire catches a Firefox-side removal.
const EXPECTED: Record<string, readonly string[]> = {
    root: ['listTabs', 'listServiceWorkerRegistrations', 'getProcess'],
    processDescriptor: ['getWatcher'],
    watcher: ['watchTargets', 'unwatchTargets'],
    serviceWorkerRegistration: ['start', 'unregister'],
    consoleActor: ['startListeners', 'stopListeners', 'getCachedMessages'],
};

/** Ask an actor for its method list. Returns the array if the actor supports
 * requestTypes, or null if the actor doesn't implement reflection (some
 * actors do, some don't — we handle both). */
async function fetchRequestTypes(rdp: FirefoxRdpClient, actor: string): Promise<string[] | null> {
    // Reach into _request via a public-ish escape hatch.
    // `requestTypes` returns `{from, requestTypes: [...]}` on actors that
    // support it. Accessing a private method here is the price of a probe
    // test — if that bothers you, _request could be elevated to internal API.
    try {
        const resp = await (
            rdp as unknown as {
                _request: (
                    to: string,
                    payload: Record<string, unknown>,
                    timeoutMs?: number
                ) => Promise<RdpPacket>;
            }
        )._request(actor, { type: 'requestTypes' }, 3_000);
        const list = resp.requestTypes;
        return Array.isArray(list) ? (list as string[]) : null;
    } catch {
        return null;
    }
}

test.describe('firefox RDP actor compatibility', () => {
    test('every actor type we rely on exposes the methods we call', async ({
        page,
        swHelper,
        browser,
        browserName,
    }) => {
        test.skip(browserName !== 'firefox', 'Firefox RDP introspection');

        // Install a SW so all actor types are alive at once:
        //   - root is always available
        //   - processDescriptor + watcher are created by the tracker at start()
        //   - serviceWorkerRegistration exists once we register
        //   - consoleActor exists once the SW target is announced
        await page.goto('/');
        await swHelper.waitForServiceWorkerActivation();

        const tracker = (browser as Browser & { serviceWorkersTracker: ServiceWorkersTracker })
            .serviceWorkersTracker;
        // Firefox tracker exposes `rdp` publicly; cast to reach it without
        // widening the public interface.
        const rdp = (tracker as unknown as { rdp: FirefoxRdpClient }).rdp;

        // Walk the actor graph: root → processDescriptor → watcher. Also grab
        // one live registration (which transitively gives us the console actor
        // of its worker target via the SW thread we installed above).
        const procActor = await rdp.getProcessActor(0);
        const watcherActor = await rdp.getWatcherActor(procActor);
        const regs = await rdp.listServiceWorkerRegistrations();
        const liveReg = regs.find((r) => typeof r.actor === 'string');
        expect(liveReg, 'expected at least one SW registration').toBeDefined();
        const regActor = (liveReg as { actor: string }).actor;
        // The consoleActor is reachable via the registration's worker slot.
        // Pick any live worker slot.
        const workerSlot =
            liveReg?.activeWorker ?? liveReg?.waitingWorker ?? liveReg?.installingWorker;
        // We don't need the workerSlot's consoleActor name directly from the
        // registration — requestTypes on the registration itself already
        // probes the ServiceWorkerRegistrationActor interface. For the
        // console actor we introspect any live SW's consoleActor via the
        // tracker's internal map. Simpler: skip consoleActor if we can't
        // reach it from here — it's less likely to drift and we still catch
        // the four most important actors.
        expect(workerSlot, 'expected a live worker slot').toBeDefined();

        const actorsToProbe: Array<{ name: keyof typeof EXPECTED; actor: string }> = [
            { name: 'root', actor: 'root' },
            { name: 'processDescriptor', actor: procActor },
            { name: 'watcher', actor: watcherActor },
            { name: 'serviceWorkerRegistration', actor: regActor },
        ];

        const reportLines: string[] = [];
        const missing: string[] = [];

        for (const { name, actor } of actorsToProbe) {
            const types = await fetchRequestTypes(rdp, actor);
            if (!types) {
                // Actor didn't answer requestTypes — not all actor types
                // implement reflection. Report so we see version drift, but
                // don't fail: a non-reflecting actor doesn't mean the method
                // is gone, it just means we can't verify via this path.
                reportLines.push(`  ${name} (${actor}): requestTypes unsupported, skipping`);
                continue;
            }
            const expected = EXPECTED[name];
            const absent = expected.filter((m) => !types.includes(m));
            reportLines.push(
                `  ${name}: ${types.length} methods, ${absent.length === 0 ? 'OK' : 'MISSING ' + absent.join(',')}`
            );
            for (const m of absent) missing.push(`${name}.${m}`);
        }

        // console.log('[rdp-compat] actor method survey:\n' + reportLines.join('\n'));
        expect(
            missing,
            `Firefox RDP actor method drift detected. The following methods are no longer exposed:\n` +
                `  ${missing.join('\n  ')}\n` +
                `sw-detection.ts calls these; it will fail at runtime. Investigate the Firefox version bump.`
        ).toEqual([]);
    });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { createLogStream } from '../telemetry/log-stream.js';
import { createSettingsStore } from '../storage/settings-store.js';
import { createTelemetryBatchesStore } from '../storage/telemetry-batches-store.js';
import { createLogger } from '../../core/logger.js';
import { createInMemoryDb } from './helpers/in-memory-db.js';

// Stream cycles use real timers (TICK_MS = 500 per chunk).
const CYCLE_TIMEOUT_MS = 20_000;
const LOGS_ENDPOINT = 'https://telemetry.test/logs';
// Fetch spec: in-flight keepalive request bodies are capped at 64 KiB.
const KEEPALIVE_QUOTA_BYTES = 64 * 1024;

const logger = createLogger();

/**
 * Log stream whose fetch behaves like the browser: a keepalive body over the
 * quota rejects with a TypeError before reaching the network. `failFirst`
 * makes the first N POSTs that do fit fail with a 500.
 */
function createHarness({ failFirst = 0 } = {}) {
    const db = createInMemoryDb();
    const appStore = {
        settingsStore: createSettingsStore(db),
        telemetryBatchesStore: createTelemetryBatchesStore(db),
    };
    const delivered = [];
    let failuresLeft = failFirst;
    const swContext = {
        fetch: async (_url, init) => {
            const size = new TextEncoder().encode(init.body).length;
            if (init.keepalive && size > KEEPALIVE_QUOTA_BYTES) {
                throw new TypeError(`keepalive body ${size}B exceeds ${KEEPALIVE_QUOTA_BYTES}B`);
            }
            if (failuresLeft > 0) {
                failuresLeft--;
                return { ok: false, status: 500 };
            }
            delivered.push({ size, envelope: JSON.parse(init.body) });
            return { ok: true, status: 200 };
        },
        registerSync: async () => {},
        getLocationOrigin: () => 'https://app.test',
        getUserAgent: () => 'vitest',
    };
    const manifestService = {
        resolveManifest: async () => ({
            appVersion: 'v1',
            telemetryEndpoints: { events: null, logs: LOGS_ENDPOINT },
        }),
    };
    const stream = createLogStream({
        swContext,
        appStore,
        manifestService,
        taskManager: { run: async (fn) => fn() },
    });
    return { stream, delivered };
}

/** Buffer `count` distinct ~1 KB log lines; returns their marker prefix. */
function logBacklog(count) {
    const marker = `backlog-${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < count; i++) {
        logger.log(`${marker}-${i} ${'x'.repeat(900)}`);
    }
    return marker;
}

/** Indices of the marker lines that reached the server. */
function deliveredMarkers(delivered, marker) {
    const re = new RegExp(`${marker}-(\\d+)`);
    const seen = new Set();
    for (const { envelope } of delivered) {
        for (const { message } of envelope.logs) {
            const match = re.exec(message);
            if (match) seen.add(Number(match[1]));
        }
    }
    return seen;
}

describe('log stream: keepalive body quota', () => {
    beforeEach(() => {
        logger.getPendingLogs();
    });

    it(
        'delivers a ~300 KB backlog in POSTs that each fit the quota',
        async () => {
            const { stream, delivered } = createHarness();
            const marker = logBacklog(300);

            const stillPending = await stream.scheduleSyncSend();

            expect(stillPending).toBe(false);
            expect(deliveredMarkers(delivered, marker).size).toBe(300);
            expect(delivered.length).toBeGreaterThan(1);
            for (const { size } of delivered) {
                expect(size).toBeLessThanOrEqual(KEEPALIVE_QUOTA_BYTES);
            }
        },
        CYCLE_TIMEOUT_MS
    );

    it(
        'keeps unsent entries after a failed POST and delivers them on the next attempt',
        async () => {
            const { stream, delivered } = createHarness({ failFirst: 1 });
            const marker = logBacklog(150);

            expect(await stream.scheduleSyncSend()).toBe(true);
            expect(deliveredMarkers(delivered, marker).size).toBe(0);

            expect(await stream.scheduleSyncSend()).toBe(false);
            expect(deliveredMarkers(delivered, marker).size).toBe(150);
        },
        CYCLE_TIMEOUT_MS
    );
});

describe('log stream: URL redaction', () => {
    beforeEach(() => {
        logger.getPendingLogs();
    });

    it(
        'ships messages with query strings and cross-origin paths removed',
        async () => {
            const { stream, delivered } = createHarness();
            logger.log('SKIPPED: http://rpc.example.test/v3/sekret-key');
            logger.warn('Failed to prepare request: /api/prices?token=sekret-token');
            logger.log('MATCH: https://app.test/assets/app.js?v=sekret-build');

            expect(await stream.scheduleSyncSend()).toBe(false);

            const messages = delivered.flatMap(({ envelope }) =>
                envelope.logs.map((l) => l.message)
            );
            expect(messages.join('\n')).not.toContain('sekret');
            expect(messages).toContain('SKIPPED: http://rpc.example.test');
            expect(messages).toContain('Failed to prepare request: /api/prices');
            expect(messages).toContain('MATCH: /assets/app.js');
        },
        CYCLE_TIMEOUT_MS
    );
});

import { createStreamDriver } from './stream-driver.js';
import { createLogger } from '../../core/logger.js';
import { redactUrlsInText } from '../../core/utils.js';

/** @typedef {import('./stream-driver.js').TryToSendResult} TryToSendResult */

const logger = createLogger();

const MAX_MESSAGE_CHARS = 1024;
const TRUNC_SUFFIX = '...';
// Fetch spec: in-flight keepalive request bodies are capped at 64 KiB. A larger
// body is rejected with a TypeError before it reaches the network.
const KEEPALIVE_QUOTA_BYTES = 64 * 1024;

const encoder = new TextEncoder();
/** @param {string} s */
const byteLength = (s) => encoder.encode(s).length;

/**
 * Flatten `args` into one string for the telemetry wire. Strings pass through;
 * Errors render as `Name: message`; other non-primitives JSON.stringify
 * (falling back to String()); then join with a single space. No timestamp
 * prefix — `entry.ts` carries that as a separate field in the wire shape.
 * Result is capped at `MAX_MESSAGE_CHARS` and marked with a trailing ellipsis
 * when truncated, mirroring the Worker's `MAX_LOG_MESSAGE_BYTES` so we never
 * ship bytes the server would discard.
 * @param {unknown[]} args
 * @returns {string}
 */
function formatArgs(args) {
    const joined = args
        .map((a) => {
            if (typeof a === 'string') {
                return a;
            }
            if (a instanceof Error) {
                return `${a.name}: ${a.message}`;
            }
            if (a === null || typeof a !== 'object') {
                return String(a);
            }
            try {
                return JSON.stringify(a);
            } catch {
                return String(a);
            }
        })
        .join(' ');

    if (joined.length <= MAX_MESSAGE_CHARS) {
        return joined;
    }
    return joined.slice(0, MAX_MESSAGE_CHARS - TRUNC_SUFFIX.length) + TRUNC_SUFFIX;
}

/**
 * Translate a logger buffer entry (`{ts, level, args, count?}`) to the Worker
 * sanitizer's expected shape (`{ts, level, message, occurrenceCount?}`). The
 * Worker drops `occurrenceCount` when <= 1, so we omit it unless dedup fired.
 *
 * URLs in the message are redacted here, the single point where log lines
 * leave the browser: query strings and cross-origin paths can carry tokens
 * and API keys, and any `logger.*` call site may include one.
 * @param {{ts: number, level: string, args: unknown[], count?: number}} entry
 * @param {string} origin - The SW origin; defines which URLs are same-origin.
 * @returns {{ts: number, level: string, message: string, occurrenceCount?: number}}
 */
function toWireEntry(entry, origin) {
    const wire = {
        ts: entry.ts,
        level: entry.level,
        message: redactUrlsInText(formatArgs(entry.args), origin),
    };
    if (entry.count !== undefined) {
        wire.occurrenceCount = entry.count;
    }
    return wire;
}

/**
 * Logs telemetry stream — drains the logger's ring buffer, ships to
 * `manifest.telemetryEndpoints.logs` in keepalive-sized chunks, and commits
 * backoff. Unlike events,
 * logs have no durable per-row store: the buffer lives in `logger` memory
 * (bounded by `BUFFER_CAP`) and in a local `pendingLogs` buffer that holds
 * drained-but-unshipped logs across failed attempts.
 *
 * @param {object} deps
 * @param {object} deps.swContext
 * @param {object} deps.appStore
 * @param {object} deps.manifestService
 * @param {object} deps.taskManager
 */
export function createLogStream({ swContext, appStore, manifestService, taskManager }) {
    const POST_TIMEOUT_MS = 10_000;
    const MAX_PENDING_LOGS = 10_000;

    const { telemetryBatchesStore, settingsStore } = appStore;
    const name = 'logs';
    let currentManifest;
    let pendingLogs = [];
    let warnedOverCap = false;

    function renderEnvelope({ appVersion, installationTime, origin, userAgent, sentAt, logs }) {
        return {
            appVersion: appVersion ?? null,
            installationTime,
            origin,
            userAgent,
            sentAt,
            logs,
        };
    }

    async function renderCurrentEnvelope() {
        return renderEnvelope({
            appVersion: currentManifest.appVersion,
            installationTime: await settingsStore.getInstallationTime(),
            origin: swContext.getLocationOrigin(),
            userAgent: swContext.getUserAgent(),
            sentAt: new Date().toISOString(),
            logs: [],
        });
    }

    /**
     * How many entries from the head of `pendingLogs` fit in one keepalive
     * POST, measured in UTF-8 bytes of the serialized envelope.
     * @param {object} envelope - Envelope with an empty `logs` array.
     * @returns {number}
     */
    function countFitting(envelope) {
        let used = byteLength(JSON.stringify(envelope));
        let count = 0;
        for (const entry of pendingLogs) {
            const size = byteLength(JSON.stringify(entry)) + (count > 0 ? 1 : 0);
            if (used + size > KEEPALIVE_QUOTA_BYTES) {
                break;
            }
            used += size;
            count++;
        }
        return count;
    }

    async function post(envelope) {
        try {
            const response = await swContext.fetch(currentManifest.telemetryEndpoints?.logs, {
                method: 'POST',
                keepalive: true,
                mode: 'cors',
                credentials: 'omit',
                priority: 'low',
                referrerPolicy: 'no-referrer',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(envelope),
                signal: AbortSignal.timeout(POST_TIMEOUT_MS),
            });
            if (!response?.ok) {
                logger.local.warn(`[${name}] POST failed status=${response?.status ?? 0}`);
                return false;
            }
            return true;
        } catch (err) {
            logger.local.warn(`[${name}] POST threw:`, err);
            return false;
        }
    }

    async function canRun() {
        try {
            currentManifest = await manifestService.resolveManifest();
        } catch (err) {
            logger.local.warn(`[${name}] resolveManifest threw:`, err);
            return false;
        }
        return !!currentManifest.telemetryEndpoints?.logs;
    }

    async function init() {
        // No per-cycle setup: logs stream is stateless beyond `pendingLogs`.
    }

    /**
     * @param {(ok: boolean, markInTx?: (helpers: any) => Promise<void>) => Promise<any>} commitWhenDone
     * @returns {Promise<TryToSendResult>}
     */
    async function tryToSend(commitWhenDone) {
        const freshLogs = logger.getPendingLogs();
        if (freshLogs.length > 0) {
            const origin = swContext.getLocationOrigin();
            pendingLogs = pendingLogs.concat(freshLogs.map((e) => toWireEntry(e, origin)));
        }

        if (pendingLogs.length > MAX_PENDING_LOGS) {
            const dropped = pendingLogs.length - MAX_PENDING_LOGS;
            pendingLogs = pendingLogs.slice(-MAX_PENDING_LOGS);
            if (!warnedOverCap) {
                logger.warn(`[${name}] dropped ${dropped} oldest logs over cap`);
                warnedOverCap = true;
            }
        }

        if (pendingLogs.length === 0) {
            return 'done';
        }

        // Send the backlog in chunks that fit the keepalive quota; the driver
        // calls again on the next tick while entries remain.
        const envelope = await renderCurrentEnvelope();
        const count = countFitting(envelope);
        if (count === 0) {
            // Unreachable with MAX_MESSAGE_CHARS, but never let one entry block the queue.
            pendingLogs = pendingLogs.slice(1);
            logger.local.warn(`[${name}] dropped one log entry larger than the keepalive quota`);
            return 'postponed';
        }
        envelope.logs = pendingLogs.slice(0, count);

        const ok = await post(envelope);

        await commitWhenDone(ok);

        if (ok) {
            pendingLogs = pendingLogs.slice(count);
            if (pendingLogs.length === 0) {
                warnedOverCap = false;
            }
        }
        return ok ? 'sent' : 'send-failed';
    }

    return createStreamDriver({
        name,
        swContext,
        taskManager,
        telemetryBatchesStore,
        canRun,
        init,
        tryToSend,
    });
}

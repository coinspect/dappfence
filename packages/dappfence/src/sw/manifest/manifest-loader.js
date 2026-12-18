/**
 * Manifest Loader
 * Owns the boundary between raw external manifest JSON and the normalized
 * in-memory shape: fetching, signature verification, normalization, and store
 * handoff.
 */

import {
    ASSET_TYPE,
    CONTENT_ACTION_TYPE,
    LOG_LEVEL,
    MODE,
    PATH_RULE_TYPE,
    VERIFICATION_STATUS,
} from '../../core/constants.js';
import { calculateHash } from '../../core/crypto.js';
import { createSingleFlight, hasConfigManifest } from '../../core/utils.js';
import { toPathname, verifyManifestSignature } from './verification.js';
import { createLogger } from '../../core/logger.js';
import { validateMessages } from '../../messages/index.js';

/** @typedef {import('../../core/constants.js').AssetType} AssetType */
/** @typedef {import('../../core/constants.js').ManifestLoadReason} ManifestLoadReason */
/** @typedef {import('../../core/constants.js').Mode} Mode */

/**
 * Deterministic appVersion from the signed manifest payload: the SRI-formatted
 * SHA-256 of `JSON.stringify(pay)`, i.e. `sha256-<base64>`. Hashes the raw pay
 * (not the SW-normalized manifest) so a server with the same envelope derives
 * the same id. Same `sha256-...` convention used elsewhere in the codebase
 * (file hashes, SRI attributes), so appVersion is directly comparable without
 * any reformatting dance.
 * @param {object} pay - Raw signed payload (signatureResult.payload).
 * @returns {Promise<string>}
 */
const deriveAppVersion = async (pay) => {
    const payStr = JSON.stringify(pay);
    return calculateHash(new TextEncoder().encode(payStr));
};

/**
 * Loader output. `.status.isViolation` is the branch check at call sites;
 * producer code sets `manifest`/`appVersion` on MATCH and `reason` on
 * MANIFEST_UNTRUSTED. Tests + runtime devAsserts guard the per-branch
 * invariants.
 * @typedef {{
 *   status: typeof VERIFICATION_STATUS.MATCH | typeof VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
 *   url: string,
 *   fileKey: string,
 *   assetType: AssetType,
 *   manifest?: object,
 *   appVersion?: string,
 *   reason?: ManifestLoadReason,
 *   expectedHashes?: string[],
 *   actualHash?: string,
 *   httpStatus?: number,
 * }} ManifestLoadResult
 */

const logger = createLogger();

// Abort the manifest fetch if the server/network hangs. 10s is generous for
// a small signed JSON and still bounds SW install time if the CDN is dead.
const MANIFEST_FETCH_TIMEOUT_MS = 10_000;

// Logs sampling default when the manifest doesn't specify (or is missing).
// 1-in-1000 — conservative baseline so a stray logsEndpoint without an
// explicit logsFilter doesn't fan logs out to every install.
export const DEFAULT_LOGS_FILTER = 1000;

// Reads a build-time flag with a caller-supplied default. Not `isFeatureEnabled`
// because it collapses "missing" and "explicitly false" — the tri-state needs both.
const flagOrDefault = (name, defaultValue) => {
    if (typeof __FEATURES__ === 'undefined' || __FEATURES__ === null) {
        return defaultValue;
    }
    const v = __FEATURES__[name];
    if (v === undefined) {
        return defaultValue;
    }
    return v === true;
};

/**
 * Normalize raw manifest input into the shape the SW consumes.
 *
 * `files` entries may be a single hash string, an array of hash strings, or
 * `{ hash }` objects; all forms collapse to a string[] so downstream verifiers
 * can `.includes(actualHash)` uniformly. Arrays support CDN-served assets
 * whose bytes vary across regions or releases — every known-good hash
 * verifies while unexpected content still blocks.
 *
 * The `csp` block always resolves to a fully-populated shape so downstream
 * `buildCspHeader` never has to consult feature flags itself. The tri-state
 * (`upgradeInsecureRequests`, `reportSample`) is resolved here against the
 * `csp_upgrade_insecure_requests` and `csp_report_sample` build-time flags.
 */
export const normalizeManifestData = (manifestData) => {
    const toArray = (entry) => {
        if (Array.isArray(entry)) {
            return entry;
        }
        if (typeof entry === 'string') {
            return [entry];
        }
        if (entry?.hash) {
            return [entry.hash];
        }
        return [];
    };

    const normalizedFiles = {};
    if (typeof manifestData === 'object' && manifestData !== null) {
        const source =
            manifestData.files && typeof manifestData.files === 'object'
                ? manifestData.files
                : manifestData;
        for (const [filePath, entry] of Object.entries(source)) {
            normalizedFiles[filePath] = toArray(entry);
        }
    }

    const rawCsp =
        manifestData?.csp && typeof manifestData.csp === 'object' ? manifestData.csp : {};
    const arr = (v) => (Array.isArray(v) ? v : []);
    const csp = {
        // Integrator opt-out: `enabled: false` disables CSP header injection
        // entirely for this manifest. When disabled the SW leaves the origin's
        // CSP headers (if any) untouched. Defaults to true; missing manifest.csp
        // or missing `enabled` field both keep CSP on.
        enabled: rawCsp.enabled !== false,
        scriptOrigins: arr(rawCsp.scriptOrigins),
        connectOrigins: arr(rawCsp.connectOrigins),
        formActionOrigins: arr(rawCsp.formActionOrigins),
        frameOrigins: arr(rawCsp.frameOrigins),
        mediaOrigins: arr(rawCsp.mediaOrigins),
        manifestSrcOrigins: arr(rawCsp.manifestSrcOrigins),
        imgOrigins: arr(rawCsp.imgOrigins),
        fontOrigins: arr(rawCsp.fontOrigins),
        styleOrigins: arr(rawCsp.styleOrigins),
        frameAncestors: arr(rawCsp.frameAncestors),
        // Pass-through: user supplies fully-formed CSP source tokens (keywords
        // like 'self' / 'none' / 'strict-dynamic' include their own quotes; URLs
        // and schemes are bare). Null = unset → csp.js defaults to `'self'`.
        workerSrc:
            typeof rawCsp.workerSrc === 'string'
                ? [rawCsp.workerSrc]
                : Array.isArray(rawCsp.workerSrc)
                  ? rawCsp.workerSrc.filter((s) => typeof s === 'string')
                  : null,
        // DOM-XSS defense-in-depth. `require-trusted-types-for 'script'` forces
        // every DOM sink (innerHTML, eval, etc.) through a Trusted Types policy
        // before executing. The only currently-defined sink group is 'script',
        // so this is a boolean. `trusted-types <names>` allowlists which policy
        // names may be created with trustedTypes.createPolicy(). Pass-through:
        // user supplies raw tokens (policy names bare, keywords like 'none' /
        // 'allow-duplicates' quoted).
        requireTrustedTypesFor:
            rawCsp.requireTrustedTypesFor === true || rawCsp.requireTrustedTypesFor === 'script',
        trustedTypes:
            typeof rawCsp.trustedTypes === 'string'
                ? [rawCsp.trustedTypes]
                : Array.isArray(rawCsp.trustedTypes)
                  ? rawCsp.trustedTypes.filter((s) => typeof s === 'string')
                  : null,
        // iframe-sandbox restrictions applied to the response document itself.
        // Empty array → full lockdown; non-empty → whatever allow-* tokens the
        // user provides. Only emitted when set (never-default: this directive
        // cannot be reversed by anything in the document, so emission is strictly
        // opt-in).
        sandbox:
            typeof rawCsp.sandbox === 'string'
                ? [rawCsp.sandbox]
                : Array.isArray(rawCsp.sandbox)
                  ? rawCsp.sandbox.filter((s) => typeof s === 'string')
                  : null,
        upgradeInsecureRequests:
            typeof rawCsp.upgradeInsecureRequests === 'boolean'
                ? rawCsp.upgradeInsecureRequests
                : flagOrDefault('csp_upgrade_insecure_requests', true),
        reportSample:
            typeof rawCsp.reportSample === 'boolean'
                ? rawCsp.reportSample
                : flagOrDefault('csp_report_sample', false),
        reportUri: typeof rawCsp.reportUri === 'string' ? rawCsp.reportUri : null,
        reportOnly: rawCsp.reportOnly === true,
        wasmUnsafeEval: rawCsp.wasmUnsafeEval === true,
        pages:
            rawCsp.pages && typeof rawCsp.pages === 'object' && !Array.isArray(rawCsp.pages)
                ? rawCsp.pages
                : {},
    };

    const rawTelemetry =
        manifestData?.telemetry && typeof manifestData.telemetry === 'object'
            ? manifestData.telemetry
            : {};
    const telemetry = {
        // Null = channel disabled at manifest level; services.js config may
        // still supply a bootstrap fallback.
        eventsEndpoint:
            typeof rawTelemetry.eventsEndpoint === 'string' ? rawTelemetry.eventsEndpoint : null,
        logsEndpoint:
            typeof rawTelemetry.logsEndpoint === 'string' ? rawTelemetry.logsEndpoint : null,
        // 1-in-N sampling for logs; `installationTime % logsFilter === 0` opts in.
        // Non-positive / noninteger values collapse to DEFAULT_LOGS_FILTER.
        logsFilter:
            Number.isInteger(rawTelemetry.logsFilter) && rawTelemetry.logsFilter >= 1
                ? rawTelemetry.logsFilter
                : DEFAULT_LOGS_FILTER,
        logsInstallationRange: {
            from: Number.isInteger(rawTelemetry.logsInstallationRange?.from)
                ? rawTelemetry.logsInstallationRange.from
                : null,
            to: Number.isInteger(rawTelemetry.logsInstallationRange?.to)
                ? rawTelemetry.logsInstallationRange.to
                : null,
        },
    };

    const logsMinLevel =
        typeof manifestData?.logsMinLevel === 'string' &&
        Object.values(LOG_LEVEL).includes(manifestData.logsMinLevel)
            ? manifestData.logsMinLevel
            : null;

    return {
        ...(typeof manifestData === 'object' && manifestData !== null ? manifestData : {}),
        files: normalizedFiles,
        pathRules: filterKnownPathRules(manifestData?.pathRules),
        contentRules: filterKnownContentRules(manifestData?.contentRules),
        redirects: normalizeRedirects(manifestData?.redirects),
        mode: resolveMode(manifestData?.mode),
        csp,
        messages: normalizeMessages(manifestData?.messages),
        telemetry,
        logsMinLevel,
    };
};

/**
 * Permissive mode resolver for the SW. Unknown values fall back to the
 * safer REPORTING mode (log-only) and emit a warning so operators see the
 * mismatch without losing their site. Throwing here would brick every
 * DF-protected page whose manifest contains a typo.
 * @param {unknown} value
 * @returns {Mode}
 */
function resolveMode(value) {
    if (value == null) {
        return MODE.REPORTING;
    }
    if (
        typeof value === 'string' &&
        /** @type {string[]} */ (Object.values(MODE)).includes(value)
    ) {
        return /** @type {Mode} */ (value);
    }
    logger.warn(
        `manifest.mode: unknown value ${JSON.stringify(value)}, falling back to ${MODE.REPORTING}. Expected one of: ${Object.values(MODE).join(', ')}.`
    );
    return MODE.REPORTING;
}

/**
 * Drop rules with unrecognized `type`, warn on each drop. Known-type rules
 * pass through untouched — their body-level fields (status, url, etc.) are
 * validated by the rule handlers in rules.js.
 * @param {unknown} rules
 * @returns {Array}
 */
function filterKnownPathRules(rules) {
    if (!Array.isArray(rules)) {
        return [];
    }
    return rules.filter((rule, i) => {
        if (!rule || typeof rule !== 'object') {
            logger.warn(`manifest.pathRules[${i}]: not an object, skipping.`);
            return false;
        }
        if (!Object.values(PATH_RULE_TYPE).includes(rule.type)) {
            logger.warn(
                `manifest.pathRules[${i}].type: unknown value ${JSON.stringify(rule.type)}, skipping. Expected one of: ${Object.values(PATH_RULE_TYPE).join(', ')}.`
            );
            return false;
        }
        return true;
    });
}

/**
 * Drop contentRules with unrecognized `action.type` (or missing action);
 * warn on each drop. Known-action rules pass through untouched.
 * @param {unknown} rules
 * @returns {Array}
 */
function filterKnownContentRules(rules) {
    if (!Array.isArray(rules)) {
        return [];
    }
    return rules.filter((rule, i) => {
        if (!rule || typeof rule !== 'object' || !rule.action || typeof rule.action !== 'object') {
            logger.warn(`manifest.contentRules[${i}]: missing or malformed action, skipping.`);
            return false;
        }
        if (!Object.values(CONTENT_ACTION_TYPE).includes(rule.action.type)) {
            logger.warn(
                `manifest.contentRules[${i}].action.type: unknown value ${JSON.stringify(rule.action.type)}, skipping. Expected one of: ${Object.values(CONTENT_ACTION_TYPE).join(', ')}.`
            );
            return false;
        }
        return true;
    });
}

/**
 * Integrator text overrides. manifest-tools already rejects bad entries at
 * build time; this re-checks so a hand-built manifest can only ever supply
 * known keys with plain-text values (see src/messages/index.js).
 */
const normalizeMessages = (raw) => {
    const { messages, errors } = validateMessages(raw);
    for (const error of errors) {
        logger.warn(`Dropping manifest message (${error})`);
    }
    return messages;
};

const normalizeRedirects = (raw) => {
    if (!Array.isArray(raw)) {
        return [];
    }
    const seenFroms = new Set();
    const kept = [];
    for (const entry of raw) {
        const skip = (why) => {
            logger.warn(`Dropping redirect entry (${why}): ${JSON.stringify(entry)}`);
            return null;
        };
        if (
            !entry ||
            typeof entry.from !== 'string' ||
            typeof entry.to !== 'string' ||
            entry.to.length === 0
        ) {
            skip('bad shape');
            continue;
        }
        if (/^(javascript|data):/i.test(entry.to)) {
            skip('unsafe scheme in to');
            continue;
        }
        if (entry.to === entry.from) {
            skip('self-loop');
            continue;
        }
        if (seenFroms.has(entry.from)) {
            skip('duplicate from');
            continue;
        }
        if (entry.status !== undefined && !Number.isInteger(entry.status)) {
            skip('non-integer status');
            continue;
        }
        seenFroms.add(entry.from);
        kept.push({ from: entry.from, to: entry.to, status: entry.status });
    }
    return kept;
};

/**
 * @param {object} deps
 * @param {object} deps.swContext
 * @param {object} deps.appStore
 * @param {object} deps.config - Must include manifestUrl, manifestSignatureType, manifestSignatureIdentity
 */
export const createManifestLoader = ({ swContext, appStore, config }) => {
    const { trustedManifestStore } = appStore;
    const singleFlight = createSingleFlight();
    const { manifestUrl, manifestSignatureType, manifestSignatureIdentity } = config;
    const manifestFileKey = manifestUrl
        ? toPathname(manifestUrl, swContext.getLocationHref())
        : null;

    // Stamp every result with the manifest identity fields so callers never
    // have to repeat them and recordSecurityViolation can assert they're present.
    /**
     * @param {Omit<ManifestLoadResult, 'url' | 'fileKey' | 'assetType'>} fields
     * @returns {ManifestLoadResult}
     */
    const manifestResult = (fields) => ({
        url: manifestUrl,
        fileKey: manifestFileKey,
        assetType: ASSET_TYPE.MANIFEST,
        ...fields,
    });

    // Concurrent calls race through addLatest in arrival order; IDB serializes
    // the writes. Both are signature-verified before storing, so the race only
    // picks which trusted manifest is current, never admits an untrusted one.
    const storeManifestFromResponse = async (response) => {
        try {
            const json = await response.json();
            const signatureResult = verifyManifestSignature(
                manifestSignatureType,
                manifestSignatureIdentity,
                json
            );
            if (signatureResult.status.isViolation) {
                return manifestResult(signatureResult);
            }
            const appVersion = await deriveAppVersion(signatureResult.payload);
            const manifest = normalizeManifestData(signatureResult.payload);
            await trustedManifestStore.addLatest({ appVersion, signedEnvelope: json, manifest });
            logger.setMinLevel(manifest.logsMinLevel ?? config.logsMinLevel ?? 'log');
            logger.log(
                `Loaded manifest, app version: ${appVersion.substring(0, 12)}... (${Object.keys(manifest.files).length} files)`
            );
            return manifestResult({ status: VERIFICATION_STATUS.MATCH, manifest, appVersion });
        } catch (error) {
            logger.error('Error processing manifest:', error);
            return manifestResult({
                status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
                reason: 'MANIFEST_PARSE_ERROR',
            });
        }
    };

    const loadManifestFromUrl = async (url) => {
        logger.log(`Loading manifest from ${url} fileKey: ${manifestFileKey}`);
        try {
            const response = await swContext.fetch(url, {
                cache: 'no-cache',
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
                headers: { 'x-dappfence': 'manifest-load' },
            });
            if (response && response?.ok) {
                return storeManifestFromResponse(response);
            }
            logger.error(`Failed to load manifest: ${response?.status} ${response?.statusText}`);
            return manifestResult({
                status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
                reason: 'MANIFEST_FETCH_BAD_STATUS',
                httpStatus: response?.status,
            });
        } catch (error) {
            logger.error('Error loading manifest:', error);
        }
        return manifestResult({
            status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
            reason: 'MANIFEST_FETCH_EXCEPTION',
        });
    };

    const fetchAndStoreManifest = async () => {
        if (!hasConfigManifest(config)) {
            return manifestResult({
                status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
                reason: 'CONFIG_ERROR',
            });
        }
        return singleFlight(async () => loadManifestFromUrl(manifestUrl));
    };

    const resolveLatest = async () => {
        const cached = await trustedManifestStore.getLatest();
        if (cached) {
            logger.local.log(
                `Resolved manifest from cache ${cached.appVersion} ${cached.manifest.mode}`
            );
            return cached;
        }
        const fetched = await fetchAndStoreManifest();
        logger.log(
            `Resolved manifest from network ${fetched?.appVersion} ${fetched?.manifest?.mode}`
        );
        return fetched;
    };

    return {
        storeManifestFromResponse,
        fetchAndStoreManifest,
        resolveLatest,
        getManifestHistory: trustedManifestStore.getAll,
    };
};

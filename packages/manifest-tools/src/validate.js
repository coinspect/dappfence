/**
 * Build-time manifest payload validator.
 *
 * Strict — throws `Error` on any unknown enum value, malformed file hash,
 * malformed URL, or type mismatch. Called from `signManifest` by default so
 * no caller can produce a signed manifest with fields the SW won't accept.
 *
 * Posture split (see docs/manifest-schema-validation.md):
 *   - manifest-tools here: STRICT — fail loud at build time. Typos = broken build.
 *   - sw/manifest-loader normalizeManifestData: PERMISSIVE — warn + fallback.
 *     SW cannot throw on a signed manifest at runtime without bricking
 *     every site DappFence protects.
 *
 * Both layers consume the same enum constants from `@dappfence/core/constants`
 * so there is a single source of truth per field.
 */

import {
    MODE,
    PATH_RULE_TYPE,
    CONTENT_ACTION_TYPE,
    TRANSFORM,
    SIGNATURE_TYPE,
    LOG_LEVEL,
} from '@dappfence/core/constants';

const SHA256_RE = /^sha256-[A-Za-z0-9+/=]+$/;

function isValidManifestFilePath(p) {
    if (p.startsWith('/')) {
        return true;
    }
    if (p.startsWith('http://') || p.startsWith('https://')) {
        try {
            new URL(p);
            return true;
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * Format a list of allowed values for an error message.
 * @param {Record<string, string>} enumObj
 */
function allowed(enumObj) {
    return Object.values(enumObj)
        .map((v) => JSON.stringify(v))
        .join(', ');
}

/**
 * Throw if `value` is not a member of the enum. No-op on `undefined`.
 * @param {string} label - Dotted path like `manifest.mode` for the error message
 * @param {unknown} value
 * @param {Record<string, string>} enumObj
 */
function assertEnum(label, value, enumObj) {
    if (value === undefined) {
        return;
    }
    if (!Object.values(enumObj).includes(value)) {
        throw new Error(
            `${label}: invalid value ${JSON.stringify(value)}. Expected one of: ${allowed(enumObj)}`
        );
    }
}

/**
 * Validate `payload.files`: object mapping `/path` → `sha256-...` string.
 * Accepts the array form (`[sha256-..., sha256-...]`) too — some manifests
 * declare multiple known-good hashes per path for CDN-served assets.
 * @param {unknown} files
 */
function validateFiles(files) {
    if (files === undefined) {
        return;
    }
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
        throw new Error(`manifest.files: expected object, got ${typeof files}`);
    }
    for (const [p, entry] of Object.entries(files)) {
        if (typeof p !== 'string' || !isValidManifestFilePath(p)) {
            throw new Error(
                `manifest.files: path ${JSON.stringify(p)} must start with / or be an absolute http(s):// URL`
            );
        }
        const entries = Array.isArray(entry) ? entry : [entry];
        for (const hash of entries) {
            if (typeof hash !== 'string' || !SHA256_RE.test(hash)) {
                throw new Error(
                    `manifest.files[${JSON.stringify(p)}]: expected "sha256-..." string, got ${JSON.stringify(hash)}`
                );
            }
        }
    }
}

/**
 * @param {unknown} rules
 */
function validatePathRules(rules) {
    if (rules === undefined) {
        return;
    }
    if (!Array.isArray(rules)) {
        throw new Error(`manifest.pathRules: expected array, got ${typeof rules}`);
    }
    for (const [i, rule] of rules.entries()) {
        if (!rule || typeof rule !== 'object') {
            throw new Error(`manifest.pathRules[${i}]: expected object, got ${typeof rule}`);
        }
        assertEnum(`manifest.pathRules[${i}].type`, rule.type, PATH_RULE_TYPE);
    }
}

/**
 * @param {unknown} rules
 */
function validateContentRules(rules) {
    if (rules === undefined || rules === null) {
        return;
    }
    if (!Array.isArray(rules)) {
        throw new Error(`manifest.contentRules: expected array, got ${typeof rules}`);
    }
    for (const [i, rule] of rules.entries()) {
        if (!rule || typeof rule !== 'object') {
            throw new Error(`manifest.contentRules[${i}]: expected object, got ${typeof rule}`);
        }
        const action = rule.action;
        if (!action || typeof action !== 'object') {
            throw new Error(
                `manifest.contentRules[${i}].action: expected object, got ${typeof action}`
            );
        }
        assertEnum(`manifest.contentRules[${i}].action.type`, action.type, CONTENT_ACTION_TYPE);
        if (action.type === CONTENT_ACTION_TYPE.TRANSFORM) {
            assertEnum(
                `manifest.contentRules[${i}].action.transform`,
                action.transform,
                TRANSFORM
            );
        }
    }
}

/**
 * @param {string} label
 * @param {unknown} value
 */
function assertUrlOrNull(label, value) {
    if (value == null) {
        return;
    }
    if (typeof value !== 'string') {
        throw new Error(`${label}: expected string URL, got ${typeof value}`);
    }
    if (value.startsWith('/')) {
        return;
    }
    try {
        new URL(value);
    } catch {
        throw new Error(`${label}: not a valid URL: ${JSON.stringify(value)}`);
    }
}

/**
 * Validate a full manifest payload (the thing you hand to `signManifest`).
 * Throws `Error` on the first problem found.
 *
 * @param {object} payload
 */
export function assertValidManifestPayload(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('manifest: payload must be an object');
    }

    assertEnum('manifest.mode', payload.mode, MODE);
    assertEnum('manifest.logsMinLevel', payload.logsMinLevel, LOG_LEVEL);
    assertEnum('manifest.signatureType', payload.signatureType, SIGNATURE_TYPE);

    validateFiles(payload.files);
    validatePathRules(payload.pathRules);
    validateContentRules(payload.contentRules);

    assertUrlOrNull('manifest.csp.reportUri', payload.csp?.reportUri);
    assertUrlOrNull('manifest.telemetry.eventsEndpoint', payload.telemetry?.eventsEndpoint);
    assertUrlOrNull('manifest.telemetry.logsEndpoint', payload.telemetry?.logsEndpoint);
}

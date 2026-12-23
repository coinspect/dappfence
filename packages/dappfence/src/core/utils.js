/**
 * General-purpose utilities.
 */

/**
 * Check if a feature flag is enabled.
 * @param {string} feature - The feature name
 * @returns {boolean} true if the feature is enabled
 */
export function isFeatureEnabled(feature) {
    return __FEATURES__[feature] === true;
}

/**
 * Creates a single-flight wrapper: concurrent calls to the returned function
 * share one in-flight promise instead of starting duplicate work.
 * @returns {function} Wrapper that takes an async factory and deduplicates concurrent calls
 */
export function createSingleFlight() {
    let pending = null;
    return (fn) => {
        if (!pending) {
            pending = fn().finally(() => (pending = null));
        }
        return pending;
    };
}

/**
 * Wraps a zero-arg function so it runs on the first call and every subsequent
 * call returns the cached result — permanent cache for the wrapper's lifetime.
 * Works for sync and async; unlike createSingleFlight, the cached value is NOT
 * cleared on resolve.
 * @template T
 * @param {() => T} fn
 * @returns {() => T}
 */
export function once(fn) {
    let result;
    let called = false;
    return () => {
        if (!called) {
            result = fn();
            called = true;
        }
        return result;
    };
}

/**
 * Run an async function and swallow any throw, routing it to `onError` instead.
 * Used in SW event handlers that must not reject their waitUntil (which would
 * otherwise bubble to the browser's unhandled-error path).
 *
 * @param {() => Promise<unknown>} fn
 * @param {(error: unknown) => void} [onError]
 */
export async function safely(fn, onError) {
    try {
        await fn();
    } catch (error) {
        onError?.(error);
    }
}

/**
 * Reduce a request URL to what is safe to ship in telemetry logs: the path for
 * a same-origin URL, the origin alone for a cross-origin one. Query strings,
 * fragments and cross-origin paths can carry tokens and API keys (e.g. an RPC
 * URL like `https://rpc.example/v3/<key>`), so they never leave the browser.
 * @param {string} url
 * @param {string} base - The SW location href; it defines "same origin".
 * @returns {string}
 */
export function redactUrl(url, base) {
    try {
        const parsed = new URL(url, base);
        return parsed.origin === new URL(base).origin ? parsed.pathname : parsed.origin;
    } catch {
        return '<invalid url>';
    }
}

const ABSOLUTE_URL = /\bhttps?:\/\/[^\s"'`<>()[\]{},]+/gi;
// A relative path followed by a query string or fragment, e.g. `/api?token=x`.
const PATH_WITH_QUERY = /(^|[\s"'`(=:])(\/[^\s"'`<>?#]*)[?#][^\s"'`<>]*/g;

/**
 * Apply `redactUrl` to every URL inside free text, and strip the query string
 * and fragment from relative paths. Used where log lines leave the browser, so
 * no call site has to remember to redact.
 * @param {string} text
 * @param {string} base - The SW location href or origin.
 * @returns {string}
 */
export function redactUrlsInText(text, base) {
    return text
        .replace(ABSOLUTE_URL, (url) => redactUrl(url, base))
        .replace(PATH_WITH_QUERY, (_match, lead, path) => lead + path);
}

export function hasConfigManifest(config) {
    return !!(
        config.manifestUrl &&
        config.manifestSignatureType &&
        config.manifestSignatureIdentity
    );
}

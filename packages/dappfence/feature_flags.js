/**
 * Build-time feature flags. vite.config.js composes the effective set for
 * each build and inlines it as the __FEATURES__ global; isFeatureEnabled(name)
 * reads it at runtime.
 */

export const base = {
    // Skip the user-confirmation step on the "site locked" warning page
    // (sw/response.js folds this into the rendered template).
    auto_confirm_site_lock: false,

    // Stamp `x-dappfence: processed` on outbound requests so the test
    // harness can see what the SW touched. Observability only.
    mark_request: false,

    // Fallback mode when a manifest omits `mode`. false ⇒ REPORTING
    // (log violations, don't block); true ⇒ PROTECTED. Manifests that
    // specify `mode` override. See manifest-service.getEffectiveMode.
    default_to_protected_mode: false,

    // CORS-upgrade no-cors <script> fetches so the response body is
    // readable for hashing — otherwise opaque and unverifiable.
    force_cors_scripts: true,

    // Use the security verifier (action pipeline + CSP). Off would use
    // the hash-only basic verifier.
    enforce_content_rules: true,

    // Emit `upgrade-insecure-requests` in the CSP.
    csp_upgrade_insecure_requests: true,

    // Emit `report-sample` in the CSP so violation reports include a
    // snippet of the violating script. Off in prod to keep reports lean
    // and avoid leaking app source.
    csp_report_sample: false,
};

export const featureFlags = {
    production: base,
    development: {
        ...base,
        auto_confirm_site_lock: true,
        csp_report_sample: true, // debug visibility
        csp_upgrade_insecure_requests: false, // localhost is plain http
    },
    productionTest: {
        ...base,
        csp_upgrade_insecure_requests: false, // e2e dev server is plain http
    },
    developmentTest: {
        ...base,
        auto_confirm_site_lock: true,
        csp_report_sample: true,
        csp_upgrade_insecure_requests: false,
    },
};

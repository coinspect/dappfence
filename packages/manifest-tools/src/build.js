/**
 * Signed integrity manifest builder.
 * Pure functions for hashing files and signing manifests.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SIGNATURE_TYPE } from '@dappfence/core/constants';
import {
    sign,
    ethereumAddress,
    getPublicKey,
    hexToBytes,
    keccak256,
    recoverSigner,
} from './crypto.js';
import { assertValidManifestPayload } from './validate.js';

/**
 * Signature types `signManifest` can actually produce. The SW's runtime
 * verifier (`packages/dappfence/src/sw/manifest/verification.js`) recognizes
 * more `manifestSignatureType` values than this build-time signer
 * implements (e.g. `'personal-sign-alt'`, used only by test-app's
 * interactive wallet-signing flow, which builds its manifest by hand rather
 * than through `signManifest`). Every integration option that exposes
 * `manifestSignatureType` must validate against this list — otherwise a
 * manifest gets signed with `noble-secp256k1-recovered-eth` regardless,
 * while the script tag declares a different type, and the SW rejects the
 * mismatch as an unsupported/invalid signature.
 */
export const SUPPORTED_SIGNATURE_TYPES = Object.values(SIGNATURE_TYPE);

/**
 * Calculate SHA-256 hash of a file buffer or path.
 * @param {Buffer|string} input - File buffer or file path
 * @returns {string} SRI hash like "sha256-..."
 */
export function calculateFileHash(input) {
    const buffer = typeof input === 'string' ? readFileSync(input) : input;
    const hash = createHash('sha256').update(buffer).digest('base64');
    return `sha256-${hash}`;
}

/**
 * Calculate SHA-256 hash of a string.
 * @param {string} content
 * @returns {string} SRI hash like "sha256-..."
 */
export function calculateStringHash(content) {
    const hash = createHash('sha256').update(content, 'utf8').digest('base64');
    return `sha256-${hash}`;
}

/**
 * Sign a manifest payload and return the signed JSON string.
 *
 * Validates the payload shape against the DF enum set (MODE, PATH_RULE_TYPE,
 * CONTENT_ACTION_TYPE, TRANSFORM, SIGNATURE_TYPE, LOG_LEVEL) and throws loud
 * on any unknown value — a typo like `mode: 'PROTECTED'` fails the build
 * instead of silently shipping a manifest the SW ignores.
 *
 * Unit tests that need to sign a partial/mocked payload may pass
 * `{ skipValidation: true }` to bypass the check.
 *
 * @param {object} manifestData - The manifest payload (e.g. { files: { ... }, metadata: { ... } })
 * @param {object} keys
 * @param {string|Uint8Array} keys.secretKey - Hex string (with or without 0x) or raw bytes
 * @param {boolean} [keys.skipValidation=false] - Opt out of schema validation (tests only)
 * @returns {{ pay: object, sig: string, identity: string, signatureType: string }}
 */
export function signManifest(manifestData, { secretKey, skipValidation = false }) {
    if (!skipValidation) {
        assertValidManifestPayload(manifestData);
    }
    const skBytes =
        typeof secretKey === 'string' ? hexToBytes(secretKey.replace(/^0x/, '')) : secretKey;
    const pkBytes = getPublicKey(skBytes);
    const identity = ethereumAddress(pkBytes);
    const msg = new TextEncoder('utf-8').encode(JSON.stringify(manifestData, null, 2));
    const msgHash = keccak256(msg);
    const sig = sign(msgHash, skBytes);
    return {
        pay: manifestData,
        sig,
        identity,
        signatureType: SIGNATURE_TYPE.NOBLE_SECP256K1_RECOVERED_ETH,
    };
}

/**
 * Derive the Ethereum signer identity from a secret key hex string.
 * @param {string} secretKeyHex - 64-char hex, with or without 0x prefix
 * @returns {string} Ethereum address like "0x..."
 */
export function deriveIdentity(secretKeyHex) {
    const sk = hexToBytes(secretKeyHex.replace(/^0x/, ''));
    const pk = getPublicKey(sk);
    return ethereumAddress(pk);
}

/**
 * Verify a signed manifest file.
 * @param {string} manifestPath - Path to the manifest JSON file
 * @returns {{ identity: string }} the verified signer identity
 * @throws if unsigned or signature does not match the embedded identity
 */
export function verifyManifest(manifestPath) {
    const { sig, pay, identity } = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    if (!sig || !identity) {
        throw new Error('manifest is unsigned');
    }
    const msg = new TextEncoder('utf-8').encode(JSON.stringify(pay, null, 2));
    const msgHash = keccak256(msg);
    const recovered = recoverSigner(msgHash, sig);
    if (recovered.toLowerCase() !== identity.toLowerCase()) {
        throw new Error(`signature mismatch — expected ${identity}, recovered ${recovered}`);
    }
    return { identity };
}

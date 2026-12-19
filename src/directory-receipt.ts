import { verify, type KeyObject } from "node:crypto";

const RECEIPT_TYPE = "mb-directory-decision+jwt";
const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_IDENTIFIER_LENGTH = 256;
const DIGEST = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const ACTION = /^[a-z][a-z0-9_.:-]{0,127}$/;
const REQUIRED_CLAIMS = [
  "iss", "aud", "sub", "tenant_id", "scope", "action", "resource_digest",
  "effect", "decision_id", "membership_id", "membership_version",
  "policy_version", "policy_rule_version", "policy_scope_epoch",
  "request_nonce", "request_digest", "jti", "iat", "nbf", "exp",
] as const;

export interface DirectoryReceiptExpectedContext {
  actorId: string;
  tenantId: string;
  scope: "tenant" | "project";
  projectId?: string;
  action: string;
  resourceDigest: string;
  requestNonce: string;
  requestDigest: string;
}

export interface DirectoryReceiptVerificationOptions {
  issuer: string;
  audience: string;
  keys: ReadonlyMap<string, KeyObject>;
  expected: DirectoryReceiptExpectedContext;
  nowSeconds?: number;
  clockSkewSeconds?: number;
  maxLifetimeSeconds?: number;
  maxTokenBytes?: number;
}

export interface DirectoryDecisionReceiptClaims {
  iss: string;
  aud: string;
  sub: string;
  tenant_id: string;
  scope: "tenant" | "project";
  project_id?: string;
  action: string;
  resource_digest: string;
  effect: "allow";
  decision_id: string;
  membership_id: string;
  membership_version: number;
  policy_version: string;
  policy_rule_version: number;
  policy_scope_epoch: number;
  request_nonce: string;
  request_digest: string;
  jti: string;
  iat: number;
  nbf: number;
  exp: number;
}

export class DirectoryReceiptVerificationError extends Error {
  readonly code = "DIRECTORY_RECEIPT_REJECTED";

  constructor() {
    super("Tenant Directory decision receipt rejected.");
    this.name = "DirectoryReceiptVerificationError";
  }
}

function reject(): never {
  throw new DirectoryReceiptVerificationError();
}

function decodeCanonicalBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return reject();
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) return reject();
  return decoded;
}

function parseCanonicalJson(segment: string): Record<string, unknown> {
  let source: string;
  let parsed: unknown;
  try {
    source = decodeCanonicalBase64Url(segment).toString("utf8");
    parsed = JSON.parse(source);
  } catch {
    return reject();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reject();
  // Enforces compact deterministic JSON and rejects duplicate members because
  // JSON.parse collapses them before this round-trip comparison.
  if (JSON.stringify(parsed) !== source) return reject();
  return parsed as Record<string, unknown>;
}

function exactKeys(actual: string[], required: readonly string[]): boolean {
  if (actual.length !== required.length) return false;
  const left = [...actual].sort();
  const right = [...required].sort();
  return left.every((key, index) => key === right[index]);
}

function boundedString(value: unknown, max = MAX_IDENTIFIER_LENGTH): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validateExpected(expected: DirectoryReceiptExpectedContext): void {
  if (!expected || !boundedString(expected.actorId) || !IDENTIFIER.test(expected.actorId) ||
      !boundedString(expected.tenantId) || !IDENTIFIER.test(expected.tenantId) ||
      !boundedString(expected.action, 128) || !ACTION.test(expected.action) ||
      !DIGEST.test(expected.resourceDigest) || (!boundedString(expected.requestNonce, 256) || expected.requestNonce.length < 32) ||
      !DIGEST.test(expected.requestDigest)) return reject();

  if (expected.scope === "project") {
    if (!boundedString(expected.projectId) || !IDENTIFIER.test(expected.projectId)) return reject();
  } else if (expected.scope === "tenant") {
    if (expected.projectId !== undefined) return reject();
  } else {
    return reject();
  }
}

function validateClaims(
  claims: Record<string, unknown>,
  options: DirectoryReceiptVerificationOptions,
): void {
  const expected = options.expected;
  const allowedKeys = expected.scope === "project"
    ? [...REQUIRED_CLAIMS, "project_id"]
    : [...REQUIRED_CLAIMS];

  if (!exactKeys(Object.keys(claims), allowedKeys)) return reject();

  const stringClaims = [
    "iss", "aud", "sub", "tenant_id", "action", "resource_digest", "effect",
    "decision_id", "membership_id", "policy_version", "request_nonce",
    "request_digest", "jti",
  ] as const;
  if (stringClaims.some(key => !boundedString(claims[key]))) return reject();

  if (claims.iss !== options.issuer || claims.aud !== options.audience ||
      claims.sub !== expected.actorId || claims.tenant_id !== expected.tenantId ||
      claims.scope !== expected.scope || claims.action !== expected.action ||
      claims.resource_digest !== expected.resourceDigest || claims.effect !== "allow" ||
      claims.request_nonce !== expected.requestNonce ||
      claims.request_digest !== expected.requestDigest) return reject();

  if (expected.scope === "project") {
    if (claims.project_id !== expected.projectId) return reject();
  } else if (Object.hasOwn(claims, "project_id")) {
    return reject();
  }

  if (!DIGEST.test(claims.resource_digest as string) ||
      !DIGEST.test(claims.request_digest as string) ||
      !IDENTIFIER.test(claims.decision_id as string) ||
      !IDENTIFIER.test(claims.membership_id as string) ||
      !IDENTIFIER.test(claims.policy_version as string) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(claims.jti as string) ||
      !positiveSafeInteger(claims.membership_version) ||
      !positiveSafeInteger(claims.policy_rule_version) ||
      !positiveSafeInteger(claims.policy_scope_epoch)) return reject();

  if (![claims.iat, claims.nbf, claims.exp].every(Number.isSafeInteger)) return reject();
}

export function verifyDirectoryDecisionReceipt(
  token: string,
  options: DirectoryReceiptVerificationOptions,
): Readonly<DirectoryDecisionReceiptClaims> {
  try {
    if (!boundedString(token, options?.maxTokenBytes ?? MAX_TOKEN_BYTES) ||
        Buffer.byteLength(token, "utf8") > (options?.maxTokenBytes ?? MAX_TOKEN_BYTES) ||
        !options || !boundedString(options.issuer) || !boundedString(options.audience) ||
        !(options.keys instanceof Map) || options.keys.size < 1) return reject();

    validateExpected(options.expected);

    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => part.length === 0)) return reject();

    const header = parseCanonicalJson(parts[0]);
    if (!exactKeys(Object.keys(header), ["alg", "kid", "typ"]) ||
        header.alg !== "ES256" || header.typ !== RECEIPT_TYPE ||
        !boundedString(header.kid, 64) || !/^[A-Za-z0-9_-]{1,64}$/.test(header.kid)) return reject();

    const key = options.keys.get(header.kid);
    if (!key || key.type !== "public" || key.asymmetricKeyType !== "ec" ||
        key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return reject();

    const claims = parseCanonicalJson(parts[1]);
    validateClaims(claims, options);
    const typedClaims = claims as unknown as DirectoryDecisionReceiptClaims;

    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    const skew = options.clockSkewSeconds ?? 0;
    const maxLifetime = options.maxLifetimeSeconds ?? 30;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(skew) || skew < 0 || skew > 30 ||
        !Number.isSafeInteger(maxLifetime) || maxLifetime < 1 || maxLifetime > 60) return reject();

    const { iat, nbf, exp } = typedClaims;
    if (exp <= iat || exp - iat > maxLifetime || nbf > iat || nbf > exp ||
        iat > now + skew || nbf > now + skew || exp <= now - skew) return reject();

    const signature = decodeCanonicalBase64Url(parts[2]);
    if (signature.length !== 64) return reject();

    const valid = verify(
      "sha256",
      Buffer.from(parts[0] + "." + parts[1], "ascii"),
      { key, dsaEncoding: "ieee-p1363" },
      signature,
    );
    if (!valid) return reject();

    return Object.freeze({ ...typedClaims });
  } catch {
    return reject();
  }
}

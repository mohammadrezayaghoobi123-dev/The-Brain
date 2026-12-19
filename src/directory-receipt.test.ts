import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { test } from "node:test";
import { verifyDirectoryDecisionReceipt } from "./directory-receipt.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const keys = new Map<string, KeyObject>([["test-key-1", publicKey]]);
const expected = {
  actorId: "actor-issuer-subject-hash",
  tenantId: "tenant-a",
  scope: "project" as const,
  projectId: "project-a",
  action: "memory.read",
  resourceDigest: "a".repeat(64),
  requestNonce: "nonce-from-backend-0123456789abcdef",
  requestDigest: "b".repeat(64),
};
const nowSeconds = 1_800_000_010;

function token(
  claimOverrides: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {},
  signingKey: KeyObject = privateKey,
): string {
  const header = {
    alg: "ES256",
    kid: "test-key-1",
    typ: "mb-directory-decision+jwt",
    ...headerOverrides,
  };
  const claims = {
    iss: "https://directory.test.invalid",
    aud: "the-brain-backend-test",
    sub: expected.actorId,
    tenant_id: expected.tenantId,
    scope: expected.scope,
    project_id: expected.projectId,
    action: expected.action,
    resource_digest: expected.resourceDigest,
    effect: "allow",
    decision_id: "decision-test-1",
    membership_id: "membership-test-1",
    membership_version: 3,
    policy_version: "policy-test-v1",
    policy_rule_version: 2,
    policy_scope_epoch: 4,
    request_nonce: expected.requestNonce,
    request_digest: expected.requestDigest,
    jti: "receipt-test-unique-1",
    iat: nowSeconds - 1,
    nbf: nowSeconds - 1,
    exp: nowSeconds + 20,
    ...claimOverrides,
  };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = encode(header) + "." + encode(claims);
  const signature = sign("sha256", Buffer.from(input), {
    key: signingKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return input + "." + signature;
}

const options = {
  issuer: "https://directory.test.invalid",
  audience: "the-brain-backend-test",
  keys,
  nowSeconds,
  clockSkewSeconds: 2,
  maxLifetimeSeconds: 30,
  expected,
};

test("accepts an exact, short-lived ES256 Directory decision receipt", () => {
  const verified = verifyDirectoryDecisionReceipt(token(), options);
  assert.equal(verified.sub, expected.actorId);
  assert.equal(verified.effect, "allow");
  assert.equal(verified.request_nonce, expected.requestNonce);
  assert.equal(Object.isFrozen(verified), true);
});

test("rejects an invalid signature", () => {
  const { privateKey: otherPrivateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  assert.throws(() => verifyDirectoryDecisionReceipt(token({}, {}, otherPrivateKey), options));
});

test("rejects algorithm confusion, wrong typ, unknown kid, and extra JOSE headers", () => {
  for (const header of [
    { alg: "none" },
    { alg: "HS256" },
    { typ: "JWT" },
    { kid: "unknown-key" },
    { crit: ["b64"] },
  ]) {
    assert.throws(() => verifyDirectoryDecisionReceipt(token({}, header), options));
  }
});

test("rejects wrong issuer, audience, deny effect, and unknown claims", () => {
  for (const claims of [
    { iss: "https://attacker.invalid" },
    { aud: "another-service" },
    { effect: "deny" },
    { email: "attacker@example.invalid" },
  ]) {
    assert.throws(() => verifyDirectoryDecisionReceipt(token(claims), options));
  }
});

test("rejects expired, future-dated, and overlong receipts", () => {
  for (const claims of [
    { exp: nowSeconds - 3 },
    { exp: nowSeconds - 2 }, // exact now-skew boundary is expired
    { nbf: nowSeconds + 10 },
    { iat: nowSeconds - 60, exp: nowSeconds + 20 },
    { iat: nowSeconds - 2, nbf: nowSeconds - 1 },
  ]) {
    assert.throws(() => verifyDirectoryDecisionReceipt(token(claims), options));
  }
});

test("rejects Actor, tenant, project, action, resource, nonce, and request substitution", () => {
  for (const claims of [
    { sub: "attacker-actor" },
    { tenant_id: "tenant-b" },
    { project_id: "project-b" },
    { action: "memory.write" },
    { resource_digest: "c".repeat(64) },
    { request_nonce: "different-nonce-0123456789abcdef" },
    { request_digest: "d".repeat(64) },
  ]) {
    assert.throws(() => verifyDirectoryDecisionReceipt(token(claims), options));
  }
});

test("rejects a Backend challenge nonce below the minimum length", () => {
  assert.throws(() => verifyDirectoryDecisionReceipt(token(), {
    ...options,
    expected: { ...expected, requestNonce: "short" },
  }));
});

test("documents that nonce entropy must be guaranteed by the challenge issuer", () => {
  const repeatedNonce = "a".repeat(32);
  assert.doesNotThrow(() => verifyDirectoryDecisionReceipt(token({ request_nonce: repeatedNonce }), {
    ...options,
    expected: { ...expected, requestNonce: repeatedNonce },
  }));
});

test("rejects non-P-256 and non-public verification keys", () => {
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  for (const badKey of [p384, rsa, privateKey]) {
    const badKeys = new Map<string, KeyObject>([["test-key-1", badKey]]);
    assert.throws(() => verifyDirectoryDecisionReceipt(token(), { ...options, keys: badKeys }));
  }
});

test("rejects malformed scope and missing or invalid membership/policy provenance", () => {
  for (const claims of [
    { scope: "organization" },
    { membership_version: 0 },
    { policy_rule_version: -1 },
    { policy_scope_epoch: 0 },
    { membership_id: "" },
    { decision_id: "" },
  ]) {
    assert.throws(() => verifyDirectoryDecisionReceipt(token(claims), options));
  }
});

test("rejects non-canonical JSON and malformed compact JWS", () => {
  const valid = token();
  const [header, payload, signature] = valid.split(".");
  const nonCanonicalHeader = Buffer.from('{ "alg":"ES256","kid":"test-key-1","typ":"mb-directory-decision+jwt"}').toString("base64url");
  assert.throws(() => verifyDirectoryDecisionReceipt([nonCanonicalHeader, payload, signature].join("."), options));
  assert.throws(() => verifyDirectoryDecisionReceipt(valid + ".extra", options));
  assert.throws(() => verifyDirectoryDecisionReceipt("not-a-jws", options));
});

test("rejects duplicate JSON members in JOSE header and claims", () => {
  const valid = token();
  const [, payload, signature] = valid.split(".");
  const duplicateHeader = Buffer.from(
    '{"alg":"ES256","kid":"test-key-1","typ":"mb-directory-decision+jwt","typ":"mb-directory-decision+jwt"}',
  ).toString("base64url");
  assert.throws(() => verifyDirectoryDecisionReceipt(
    [duplicateHeader, payload, signature].join("."),
    options,
  ));

  const header = Buffer.from(JSON.stringify({
    alg: "ES256", kid: "test-key-1", typ: "mb-directory-decision+jwt",
  })).toString("base64url");
  const duplicateClaimsJson = Buffer.from(payload, "base64url")
    .toString("utf8")
    .replace('"effect":"allow"', '"effect":"deny","effect":"allow"');
  assert.notEqual(duplicateClaimsJson, Buffer.from(payload, "base64url").toString("utf8"));
  const duplicatePayload = Buffer.from(duplicateClaimsJson).toString("base64url");
  const input = header + "." + duplicatePayload;
  const duplicateSignature = sign("sha256", Buffer.from(input), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  assert.throws(() => verifyDirectoryDecisionReceipt(
    input + "." + duplicateSignature,
    options,
  ));
});

test("tenant-scoped receipts omit project_id and reject a fabricated project scope", () => {
  const tenantExpected = {
    ...expected,
    scope: "tenant" as const,
    projectId: undefined,
  };
  const claims = {
    iss: "https://directory.test.invalid",
    aud: "the-brain-backend-test",
    sub: expected.actorId,
    tenant_id: expected.tenantId,
    scope: "tenant",
    action: expected.action,
    resource_digest: expected.resourceDigest,
    effect: "allow",
    decision_id: "decision-tenant-test",
    membership_id: "membership-test-1",
    membership_version: 3,
    policy_version: "policy-test-v1",
    policy_rule_version: 2,
    policy_scope_epoch: 4,
    request_nonce: expected.requestNonce,
    request_digest: expected.requestDigest,
    jti: "receipt-tenant-unique-1",
    iat: nowSeconds - 1,
    nbf: nowSeconds - 1,
    exp: nowSeconds + 20,
  };
  const tenantOptions = { ...options, expected: tenantExpected };
  assert.equal(verifyDirectoryDecisionReceipt(token({ ...claims, project_id: undefined }), tenantOptions).scope, "tenant");
  assert.throws(() => verifyDirectoryDecisionReceipt(token({ ...claims, project_id: "fake-project" }), tenantOptions));
});

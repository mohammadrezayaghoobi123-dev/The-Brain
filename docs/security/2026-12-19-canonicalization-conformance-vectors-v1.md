# Canonicalization Conformance Vectors v1 — Worker / Backend

**Date:** 2026-12-19  
**Status:** DESIGN FIXTURE / SOURCE-DERIVED / NOT YET EXECUTED CROSS-RUNTIME  
**Purpose:** Prevent resource authorization digests from being treated as interchangeable with Backend idempotency request hashes.

## 1. Source facts

### Worker resource fingerprint

Source: `Chat-gpt/cloud-engineering-connector/identity/tenant-context.js`, blob `dbe4d755bb7afb014dbe2ca480be4e7511f6069f`.

The Worker computes a canonical JSON string using:
- JSON primitive encoding via ECMAScript `JSON.stringify`;
- finite numbers only, with negative zero normalized to zero;
- arrays limited to 256 elements, dense own enumerable data properties only;
- plain objects or null-prototype objects only;
- object keys sorted with JavaScript default `.sort()`;
- no symbol keys, accessors, non-enumerable own properties, cycles, or repeated object references in the active recursion path;
- at most 1,024 visited nodes and depth at most 12;
- at most 128 object keys per object;
- at most 16,384 UTF-8 bytes before SHA-256.

The resource fingerprint is SHA-256 over the UTF-8 canonical JSON bytes, lowercase hex. It has no additional domain prefix.

### Backend idempotency request hash

Source: `The-Brain/src/tools.ts`, blob `08f4d6a74efad680cf1bc2c1c3b8b262cbe1f664`.

Backend `requestHash` computes SHA-256 over:
`brain-entry-request-v1\n` + Backend `canonicalJson(parsedBrainEntry)`.

This is a distinct purpose and distinct hash domain. It is not a Tenant Directory `resourceDigest`, and must never be copied into a Directory authorization request as if it were one.

The Backend canonicalizer currently:
- recursively sorts enumerable object keys;
- filters object properties whose value is `undefined`;
- uses `JSON.stringify` for primitives;
- has no explicit bounds for depth, nodes, keys, array length, or bytes;
- does not enforce plain-object prototypes, dense arrays, or reject non-finite numbers;
- does not implement the Worker rejection profile.

The two implementations are therefore **not interchangeable**. This document does not claim RFC 8785 conformance.

## 2. Worker golden vectors

The following fixtures use only ASCII object keys and JSON-compatible values. Canonical bytes are authored explicitly; SHA-256 values are source-derived with standard SHA-256 over UTF-8 bytes.

| Vector | Canonical UTF-8 JSON | SHA-256 |
|---|---|---|
| project-inspect | `{"branch":null,"operation":"inspect","repository":"mohammadrezayaghoobi123-dev/Chat-gpt"}` | `b5398f680ad45b31b64f88a4f3dd31a4e7814f9afe081774641fda207bb2fc73` |
| project-read-file | `{"operation":"read_file","path":"src/context.ts","ref":null,"repository":"mohammadrezayaghoobi123-dev/Chat-gpt"}` | `da0bd337ae18b0dbc35276d1182851ee5ba707c60d19e7555a9aadad3e3ed092` |
| project-create-pr | `{"baseBranch":"feature/cloud-engineering-connector","files":[{"contentSha256":"0000000000000000000000000000000000000000000000000000000000000000","path":"docs/a.md","size":7}],"repository":"mohammadrezayaghoobi123-dev/Chat-gpt","title":"test"}` | `edac7959a9d5d0e5a8e4173f5952b7a3f59c0a92bf052108375b452b749ae80a` |
| negative-zero | `0` | `5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9` |
| unicode | `{"a":"é","z":"🧠"}` | `c82724d1dc5d8d8e09e3d89a9587cbd5aaf4d72b61f421a9273dce8e5ffcedda` |

The project-create-PR vector uses a deliberately synthetic all-zero content digest and a seven-byte size. It is a canonicalization fixture, not a real file or authorization grant.

## 3. Required rejection vectors

Both Worker and any future shared implementation must reject, rather than normalize, the following:
- `NaN`, positive/negative infinity;
- `undefined`, functions, symbols, BigInt;
- sparse arrays, arrays with extra own keys, accessors, or non-enumerable indexed properties;
- object accessors, symbol keys, non-enumerable own properties;
- Date, Map, Set, class instances, and other non-plain prototypes;
- cycles and recursive references;
- more than 256 array elements, 128 object keys, 1,024 nodes, depth 12, or 16,384 UTF-8 bytes.

Duplicate JSON object keys require rejection at the raw JSON parser boundary before object materialization; a normal JavaScript object cannot reveal that duplicate key syntax existed after parsing. The HTTP JSON parser currently does not expose a duplicate-key detector. Do not claim duplicate-key rejection until that parser boundary is addressed or duplicate keys are proven irrelevant to the signed bytes by a stricter transport encoding.

## 4. Required Backend-specific tests

Backend must maintain separate tests for:
1. `brain-entry-request-v1\n` idempotency request hash, preserving existing replay compatibility.
2. Future `mb-resource-v1\n` (or other explicitly selected domain) authorization resource digest, if introduced.
3. Exact input schema normalization before either hash is computed.
4. Rejection of unsupported JSON values and bounded recursion for any shared resource canonicalizer.

Do not change the existing idempotency hash prefix or canonicalization as a side effect of Actor authorization work. Changing it could invalidate persisted idempotency replay comparisons.

## 5. Adoption gate

Before Worker and Backend share a resource digest:
- implement one shared package/module or independently tested byte-identical implementations;
- run all positive and negative vectors in Worker and Backend CI;
- record the exact commit SHA and runtime version for both sides;
- prove descriptor construction is identical at each authorization call site;
- verify digest recomputation happens on the trusted server side;
- ensure action, tenant, project, and resource descriptor are bound together in the Directory decision.

**Disposition:** No runtime code changes. No change to current Worker digest or Backend idempotency behavior. Cross-repository resource digest interoperability remains UNKNOWN until executable conformance tests pass.

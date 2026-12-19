import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHttpHost } from "./http-config.js";

test("HTTP listener defaults to loopback", () => {
  assert.equal(resolveHttpHost({}), "127.0.0.1");
});

test("HTTP listener accepts IPv4 loopback addresses without opt-in", () => {
  assert.equal(resolveHttpHost({ BRAIN_HOST: "127.0.0.2" }), "127.0.0.2");
});

test("HTTP listener accepts IPv6 loopback without opt-in", () => {
  assert.equal(resolveHttpHost({ BRAIN_HOST: "::1" }), "::1");
});

test("HTTP listener rejects wildcard IPv4 bind without explicit opt-in", () => {
  assert.throws(
    () => resolveHttpHost({ BRAIN_HOST: "0.0.0.0" }),
    /Non-loopback BRAIN_HOST requires BRAIN_ALLOW_NON_LOOPBACK_BIND=true/,
  );
});

test("HTTP listener rejects wildcard IPv6 bind without explicit opt-in", () => {
  assert.throws(
    () => resolveHttpHost({ BRAIN_HOST: "::" }),
    /Non-loopback BRAIN_HOST requires BRAIN_ALLOW_NON_LOOPBACK_BIND=true/,
  );
});

test("HTTP listener accepts wildcard binds only with explicit opt-in", () => {
  assert.equal(
    resolveHttpHost({
      BRAIN_HOST: "0.0.0.0",
      BRAIN_ALLOW_NON_LOOPBACK_BIND: "true",
    }),
    "0.0.0.0",
  );
  assert.equal(
    resolveHttpHost({
      BRAIN_HOST: "::",
      BRAIN_ALLOW_NON_LOOPBACK_BIND: "true",
    }),
    "::",
  );
});

test("HTTP listener trims configured IP literals", () => {
  assert.equal(resolveHttpHost({ BRAIN_HOST: "  127.0.0.2  " }), "127.0.0.2");
});

test("HTTP listener rejects hostnames and malformed bind addresses", () => {
  assert.throws(
    () => resolveHttpHost({ BRAIN_HOST: "backend.internal" }),
    /BRAIN_HOST must be an IPv4 or IPv6 address/,
  );
});

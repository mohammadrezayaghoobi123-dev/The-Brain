import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHttpHost } from "./http-config.js";

test("HTTP listener defaults to loopback", () => {
  assert.equal(resolveHttpHost({}), "127.0.0.1");
});

test("HTTP listener accepts an explicit private IPv4 bind address", () => {
  assert.equal(resolveHttpHost({ BRAIN_HOST: "0.0.0.0" }), "0.0.0.0");
});

test("HTTP listener accepts an explicit IPv6 bind address", () => {
  assert.equal(resolveHttpHost({ BRAIN_HOST: "::" }), "::");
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

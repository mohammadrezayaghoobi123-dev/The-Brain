import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeHttpError } from "./http-errors.js";

test("untyped internal errors return 500 without exposing private details", () => {
  const result = normalizeHttpError(new Error("SQLITE_CONSTRAINT: private database detail"));
  assert.deepEqual(result, { status: 500, message: "Internal server error" });
});

test("Zod validation errors return a bounded 400 response", () => {
  const error = Object.assign(new Error("private schema details"), { name: "ZodError" });
  assert.deepEqual(normalizeHttpError(error), { status: 400, message: "Invalid request" });
});

test("explicit client errors preserve their status and safe message", () => {
  const error = Object.assign(new Error("Admin required"), { status: 403 });
  assert.deepEqual(normalizeHttpError(error), { status: 403, message: "Admin required" });
});

test("server errors preserve status but never expose exception messages", () => {
  const error = Object.assign(new Error("secret SQL or filesystem path"), { status: 500 });
  assert.deepEqual(normalizeHttpError(error), {
    status: 500,
    message: "Internal server error",
  });
});

test("invalid status values are not trusted as HTTP response codes", () => {
  assert.deepEqual(normalizeHttpError({ status: 200, message: "unsafe" }), {
    status: 500,
    message: "Internal server error",
  });
});

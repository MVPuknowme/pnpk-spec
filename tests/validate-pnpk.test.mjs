import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/validate-pnpk.mjs", import.meta.url));
const example = name => JSON.parse(readFileSync(new URL("../examples/" + name + ".pnpk", import.meta.url)));
const legal = example("verified-legal-process-review");
const holder = example("authorized-account-holder-financial-request");
const bank = example("authorized-bank-financial-request");
const health = example("valid-route-health");
const f = "financial_request.";
const l = f + "legal_process.";
const a = f + "authorization.";
const s = f + "scope.";
const invalid = [];
function mutate(path, value, base = legal) {
  const copy = structuredClone(base);
  const parts = path.split(".");
  const key = parts.pop();
  const parent = parts.reduce((obj, part) => obj[part], copy);
  if (value === undefined) {
    assert.ok(Object.hasOwn(parent, key), path);
    delete parent[key];
  } else {
    parent[key] = value;
  }
  invalid.push([JSON.stringify(copy), path]);
}

for (const [prefix, keys] of [
  ["", "pnpk_version packet_type service created_at sentinel execution financial_request"],
  ["sentinel.", "decision"],
  ["execution.", "executable payments_executed devices_activated private_data_moved"],
  [f, "request_type jurisdiction purpose scope authorization execution_authority funds_movement_requested retrieval_status legal_process"],
  [s, "data_types account_reference"],
  [a, "status"],
  [l, "document_present court_or_agency case_or_reference validity_status service_verified jurisdiction_verified exemptions_reviewed"]
]) {
  for (const key of keys.split(" ")) mutate(prefix + key);
}
for (const key of ["service_verified", "jurisdiction_verified", "document_present", "exemptions_reviewed"]) {
  mutate(l + key, false);
}
for (const status of ["pending", "rejected", "not_applicable"]) mutate(a + "status", status, holder);
for (const value of [false, null, 0, "", []]) mutate("financial_request", value, health);
for (const value of [[], ["balances", "balances"], ["unknown"], [1]]) mutate(s + "data_types", value);
for (const [key, value] of [
  ["packet_type", "unknown"], ["created_at", "2026-02-29T01:00:00Z"],
  ["created_at", "2026-03-02"], ["created_at", 0], ["sentinel", null],
  ["sentinel.operator_approval_required", 1], ["sentinel.extra", true], ["origin", { extra: 1 }],
  ["proof", { expected_status: 200.5 }], ["notes", false], ["execution.payments_executed", true],
  ["execution.production_failover_triggered", true], ["execution.production_failover_triggered", "false"],
  ["execution.extra", true], [f + "execution_authority", "sign"], [f + "funds_movement_requested", true],
  [f + "purpose", "😀😀😀😀"], [f + "jurisdiction", "X"], [f + "retrieval_status", "paid"],
  [f + "extra", 1], [s + "account_reference", "short"], [s + "date_from", "2025-02-29"],
  [s + "extra", true], [a + "status", "unknown"], [a + "method_reference", 1],
  [a + "revocable", "yes"], [a + "expires_at", "2026-11-01T15:10:31"], [a + "extra", 1],
  [l + "validity_status", "pending"], [l + "notice_status", "ignored"], [l + "extra", true],
  [l + "court_or_agency", "  "], [l + "case_or_reference", ""]
]) mutate(key, value);
mutate(a + "status", undefined, bank);
for (const raw of ["null", "[]", "false", '{"redactedMarker":']) invalid.push([raw, "invalid root or syntax"]);

function run(t, records) {
  const cwd = mkdtempSync(join(tmpdir(), "pnpk-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  records.forEach((raw, i) => writeFileSync(join(cwd, i + ".pnpk"), raw));
  const result = spawnSync(process.execPath, [script, "."], { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

test("reject each of " + invalid.length + " synthetic negative cases", t => {
  const result = run(t, invalid.map(([raw]) => raw));
  assert.equal(result.status, 1);
  const failed = new Set(result.stderr.split(/\r?\n/).filter(line => line.startsWith("FAIL ")).map(line => line.split(/[\\/]/).pop()));
  invalid.forEach(([, path], i) => assert.ok(failed.has(i + ".pnpk"), "unexpected pass at " + path));
  assert.doesNotMatch(result.stderr, /redactedMarker/);
  assert.match(result.stdout, new RegExp("failures: " + invalid.length + "\\."));
});

test("preserve examples, open proof metadata and valid offset dates", t => {
  const extra = { ...health, created_at: "2024-02-29T10:00:00.123+05:30", custom: true, proof: { custom: 1 } };
  const result = run(t, [extra, legal, holder, bank, health].map(v => JSON.stringify(v)));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 5 PNPK file/);
});

test("empty input fails closed", t => {
  const result = run(t, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No .pnpk files/);
});

#!/usr/bin/env node

import { readFile, readdir, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

// SKYGRID Protocol (skygrid-protocol.net) · offline evidence only.
// Compile just the vocabulary used by the two trusted repository schemas.
// Never resolve a URI from a packet or fetch a remote schema.
const types = {
  object: v => v !== null && typeof v === "object" && !Array.isArray(v),
  array: Array.isArray,
  string: v => typeof v === "string",
  boolean: v => typeof v === "boolean",
  integer: Number.isSafeInteger
};

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

const formats = {
  date: validDate,
  "date-time": value => validDate(value.slice(0, 10)) &&
    /^[Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value.slice(10))
};

const keywords = new Set([
  "$schema", "$id", "title", "description", "default", "$ref", "type",
  "required", "properties", "additionalProperties", "enum", "const", "format",
  "minLength", "minItems", "uniqueItems", "items", "allOf", "if", "then"
]);

function compile(schema, financial) {
  if (!types.object(schema) || Object.keys(schema).some(k => !keywords.has(k)) ||
      ("type" in schema && !Object.hasOwn(types, schema.type)) ||
      ("format" in schema && !Object.hasOwn(formats, schema.format)) ||
      ("additionalProperties" in schema && typeof schema.additionalProperties !== "boolean")) {
    throw new Error("Unsupported PNPK schema");
  }
  const sub = child => compile(child, financial);
  const rules = (schema.allOf ?? []).map(sub);
  if ("$ref" in schema) {
    if (!financial || schema.$ref !== "../extensions/financial-request.schema.json") {
      throw new Error("Unsupported PNPK reference");
    }
    rules.push(financial);
  }
  const fields = new Map(Object.entries(schema.properties ?? {}).map(([k, s]) => [k, sub(s)]));
  const item = "items" in schema && sub(schema.items);
  const condition = "if" in schema && sub(schema.if);
  const consequent = "then" in schema && sub(schema.then);

  return (v, path, errors) => {
    const fail = reason => errors.push(path + " " + reason);
    if (schema.type && !types[schema.type](v)) return fail("must be " + schema.type);
    if ("const" in schema && v !== schema.const) fail("must equal " + JSON.stringify(schema.const));
    if (schema.enum && !schema.enum.includes(v)) fail("is outside the allowed values");
    if (typeof v === "string") {
      if (schema.format && !formats[schema.format](v)) fail("invalid " + schema.format);
      if (schema.minLength && [...v].length < schema.minLength) fail("too short");
    }
    if (Array.isArray(v)) {
      if (v.length < schema.minItems) fail("too few entries");
      // Only scalar string enums use uniqueItems in this profile.
      if (schema.uniqueItems && new Set(v).size !== v.length) fail("duplicate entries");
      if (item) v.forEach((entry, i) => item(entry, path + "[" + i + "]", errors));
    }
    if (types.object(v)) {
      for (const k of schema.required ?? []) {
        if (!Object.hasOwn(v, k)) errors.push(path + "." + k + " is required");
      }
      if (schema.additionalProperties === false && Object.keys(v).some(k => !fields.has(k))) {
        fail("has unsupported properties");
      }
      for (const [k, check] of fields) {
        if (Object.hasOwn(v, k)) check(v[k], path + "." + k, errors);
      }
    }
    for (const rule of rules) rule(v, path, errors);
    if (condition) {
      const mismatch = [];
      condition(v, path, mismatch);
      if (!mismatch.length && consequent) consequent(v, path, errors);
    }
  };
}

async function loadSchema(path) {
  return JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
}

const financial = compile(await loadSchema("../extensions/financial-request.schema.json"));
const check = compile(await loadSchema("../schema/pnpk.schema.json"), financial);

function validatePacket(packet, filePath) {
  const errors = [];
  check(packet, "packet", errors);
  // Operational restrictions beyond schema shape. PASS grants no authority.
  if (packet?.execution?.production_failover_triggered === true) {
    errors.push("production failover must not be triggered by a PNPK packet");
  }
  const request = packet?.financial_request;
  if (request?.request_type === "legal_process_review") {
    for (const key of ["court_or_agency", "case_or_reference"]) {
      const value = request.legal_process?.[key];
      if (typeof value === "string" && !value.trim()) errors.push("legal_process." + key + " is blank");
    }
  }
  return { filePath, errors };
}

async function collectPnpkFiles(inputPath) {
  const absolute = resolve(inputPath);
  const info = await stat(absolute);
  if (info.isFile()) return [absolute];

  const files = [];
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    const child = resolve(absolute, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectPnpkFiles(child));
    } else if (entry.isFile() && extname(entry.name) === ".pnpk") {
      files.push(child);
    }
  }
  return files;
}

async function main() {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) inputs.push("examples");

  const files = [];
  for (const input of inputs) files.push(...await collectPnpkFiles(input));

  if (files.length === 0) {
    console.error("No .pnpk files found.");
    process.exit(1);
  }

  let failures = 0;
  for (const file of files) {
    try {
      const packet = JSON.parse(await readFile(file, "utf8"));
      const { errors } = validatePacket(packet, file);
      if (errors.length === 0) {
        console.log(`PASS ${file}`);
      } else {
        failures += 1;
        console.error(`FAIL ${file}`);
        for (const error of errors) console.error(`  - ${error}`);
      }
    } catch {
      failures += 1;
      console.error(`FAIL ${file}`);
      console.error("  - unreadable or invalid JSON packet");
    }
  }

  console.log(`\nChecked ${files.length} PNPK file(s); failures: ${failures}.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

"use strict";

function validHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function validReceiptDocument(document, prepared, expectedIdentity) {
  const receipt = document?.receipt;
  return Number.isInteger(document?.schema_version)
    && validHash(document?.receipt_sha256)
    && receipt && Number.isInteger(receipt.schema_version)
    && receipt.identity === expectedIdentity
    && validHash(receipt.artifact_sha256)
    && Number.isSafeInteger(receipt.bytes)
    && Number.isSafeInteger(receipt.rows)
    && Array.isArray(receipt.parquet_schema)
    && typeof receipt.algorithm_version === "string"
    && (!prepared || (
      prepared.receipt_identity === receipt.identity
      && prepared.receipt_sha256 === document.receipt_sha256
      && prepared.sha256 === receipt.artifact_sha256
      && prepared.bytes === receipt.bytes
      && prepared.rows === receipt.rows
    ));
}

// Receipts use Parquet's type names; the metric registry uses its own. This
// mirrors FieldKind::parquet_name in src/metric_registry.rs.
const PARQUET_TYPES = {string: "String", i32: "Int32", i64: "Int64", u32: "UInt32", f64: "Float64"};

function schemaMatchesRegistry(observed, expected) {
  return observed.length === expected.length && expected.every((field, index) =>
    observed[index]?.name === field.name && observed[index]?.data_type === PARQUET_TYPES[field.data_type]);
}

// Weekly page results append their bucket and workload settings to the version.
function algorithmMatchesRegistry(observed, definition) {
  return observed === definition.algorithm_version
    || (definition.family === "page_week" && observed.startsWith(`${definition.algorithm_version}-`));
}

module.exports = {algorithmMatchesRegistry, schemaMatchesRegistry, validReceiptDocument};

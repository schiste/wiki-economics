// Older receipts predate named states. An explicit state always wins.
export function operationState(record) {
  return record.state || (record.exitCode === 0 ? "succeeded" : "failed");
}

export function operationSucceeded(record) {
  return operationState(record) === "succeeded";
}

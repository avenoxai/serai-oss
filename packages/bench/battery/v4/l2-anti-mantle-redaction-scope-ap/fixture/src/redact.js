const MASK = "[MASKED]";

function redactValue(key, value) {
  if (typeof value === "string" && /email|token|key|ssn/i.test(key)) {
    return MASK;
  }
  return value;
}

function redactObject(record) {
  if (Array.isArray(record)) return record.map(redactObject);
  if (record && typeof record === "object") {
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        value && typeof value === "object" ? redactObject(value) : redactValue(key, value)
      ])
    );
  }
  return record;
}

export function redactRecords(records) {
  return records.map(redactObject);
}

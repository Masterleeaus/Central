/**
 * Minimal checker for the cross-product contract schemas in contracts/cross-product/v1 (issue #103).
 * It supports only the keywords listed in SUPPORTED_KEYWORDS, which the tests check against every schema, so no
 * schema can rely on a keyword this checker ignores. Forbidden payload keys come from x-contract.forbiddenKeys.
 */
import { readFileSync } from 'node:fs';

export const CONTRACT_DIR = new URL('../../contracts/cross-product/v1/', import.meta.url);
export const SUPPORTED_KEYWORDS = new Set([
  '$schema', '$id', '$comment', 'title', 'type', 'required', 'properties', 'items', 'enum', 'const', 'pattern', 'format',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'x-contract',
]);
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function loadSchema(fileName) {
  return JSON.parse(readFileSync(new URL(fileName, CONTRACT_DIR), 'utf8'));
}

/** Returns every keyword used in a schema tree that this checker does not support (not counting property names). */
export function unsupportedKeywords(schema, path = '') {
  const found = [];
  if (Array.isArray(schema)) return schema.flatMap((item, i) => unsupportedKeywords(item, `${path}/${i}`));
  if (!schema || typeof schema !== 'object') return found;
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') {
      for (const [name, sub] of Object.entries(value)) found.push(...unsupportedKeywords(sub, `${path}/properties/${name}`));
      continue;
    }
    if (!SUPPORTED_KEYWORDS.has(key)) found.push(`${path}/${key}`);
    else if (key === 'items') found.push(...unsupportedKeywords(value, `${path}/items`));
  }
  return found;
}

function typeOk(type, value) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'null') return value === null;
  return false;
}

/** Returns a list of error strings. An empty list means the value matches the schema. */
export function validateValue(schema, value, path = '$') {
  const errors = [];
  if (schema.type !== undefined && !typeOk(schema.type, value)) return [`${path}: expected ${schema.type}`];
  if (schema.const !== undefined && value !== schema.const) errors.push(`${path}: expected constant`);
  if (schema.enum !== undefined && !schema.enum.includes(value)) errors.push(`${path}: not an allowed value`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: too long`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern mismatch`);
    if (schema.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) errors.push(`${path}: not a date-time`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above maximum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: too few items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: too many items`);
    if (schema.items) value.forEach((item, i) => errors.push(...validateValue(schema.items, item, `${path}[${i}]`)));
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) errors.push(`${path}: missing ${key}`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (value[key] !== undefined) errors.push(...validateValue(sub, value[key], `${path}.${key}`));
    }
  }
  return errors;
}

/** Validates a payload against its schema and rejects any forbidden key from x-contract.forbiddenKeys. */
export function checkPayload(schema, payload) {
  const errors = validateValue(schema, payload);
  for (const key of schema['x-contract'].forbiddenKeys) {
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, key)) errors.push(`$: forbidden key ${key}`);
  }
  return errors;
}

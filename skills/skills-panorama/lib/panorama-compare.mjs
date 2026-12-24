// Compare explicitly supplied local reports. Never resolve paths found in the data.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { readBounded } from './panorama-governance.mjs';

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const HEX = /^[a-f0-9]{64}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const validText = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512
  && s.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(s);
const compareText = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function requireFact(condition, code) {
  if (!condition) throw new Error(code);
}

// JSON.parse checks the grammar, but discards earlier values of duplicate keys.
// Walk the original tokens too, decoding escaped keys before checking uniqueness.
export function parseReport(bytes) {
  let text, doc;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    doc = JSON.parse(text);
  } catch {
    throw new Error('invalid_report_json');
  }
  const stack = [];
  const tokens = /"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/gu;
  let count = 0;
  for (const [token] of text.matchAll(tokens)) {
    requireFact(++count <= 2_000_000, 'report_token_limit');
    if (token === '{' || token === '[') {
      requireFact(stack.length < 64, 'report_depth_limit');
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1);
      requireFact(!keys.has(key), 'duplicate_report_key');
      keys.add(key);
    }
  }
  return doc;
}

function timestamp(value) {
  requireFact(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
  'invalid_observation_time');
  return value;
}

// v1 hashes the ASCII JSON tuple with a space after each comma, including
// escaped UTF-16 surrogate pairs. These tokens are private joins, not credentials.
function sourceKey(v) {
  const tuple = [v.repository_id, v.collection_id, v.source_path];
  requireFact(tuple.every(validText) && validText(v.resolved_revision)
    && typeof v.collection_tree_digest === 'string' && DIGEST.test(v.collection_tree_digest),
  'incomplete_source_binding');
  const encoded = tuple.map((s) => JSON.stringify(s).replace(/[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`));
  return sha(`[${encoded.join(', ')}]`);
}

function observation(bytes) {
  const doc = parseReport(bytes);
  requireFact(doc?.schema_version === 'skills-refiner.panorama.v2'
    && validText(doc.generation_id) && Array.isArray(doc.agents) && Array.isArray(doc.entries)
    && ['COMPLETE', 'DEGRADED'].includes(doc.collectors?.status), 'invalid_panorama_v2');
  const ids = new Set();
  const agents = [];
  for (const a of doc.agents) {
    requireFact(validText(a?.id) && typeof a.present === 'boolean' && !ids.has(a.id), 'invalid_agent_scope');
    ids.add(a.id);
    if (a.present) agents.push(a.id);
  }
  const frame = {
    generation: doc.generation_id, at: timestamp(doc.generated_at), report: sha(bytes),
    collector: doc.collectors.status, agents: agents.sort(compareText), build: null,
  };
  requireFact(ids.size <= 512, 'agent_scope_limit');
  const entries = new Map();
  let paths = 0;
  for (const [i, entry] of doc.entries.entries()) {
    const identity = entry?.identity;
    requireFact(validText(identity?.name) && Array.isArray(identity.variants) && identity.variants.length,
      'missing_identity_or_variants');
    for (const [j, v] of identity.variants.entries()) {
      const path = v?.canonical_target;
      requireFact(typeof path === 'string' && path.length <= 8192 && path.isWellFormed()
        && path.startsWith('/') && !path.endsWith('/') && !path.includes('\0') && posix.normalize(path) === path
        && Array.isArray(v.canonical_targets) && v.canonical_targets.length === 1 && v.canonical_targets[0] === path,
      'ambiguous_or_invalid_target');
      requireFact(++paths <= 50_000, 'comparison_row_limit');
      for (const values of [v.observed_paths, v.observed_locations]) {
        requireFact(values == null || (Array.isArray(values) && values.length <= 4096
          && values.every((value) => typeof value === 'string' && value.length <= 8192)),
        'invalid_observed_locations');
      }
      const name = identity.name;
      const target = sha(path);
      const key = `${name}\0${target}`;
      requireFact(!entries.has(key), 'duplicate_name_target');
      const level = v.qualification;
      requireFact(level === 'source_qualified' || level === 'path_qualified', 'unsupported_qualification');
      const qualified = level === 'source_qualified';
      const body = v.content_fingerprint;
      requireFact(body === null || (typeof body === 'string' && HEX.test(body)), 'invalid_body_fingerprint');
      const side = {
        ref: `/entries/${i}/identity/variants/${j}`, level, body: body === null ? null : `sha256:${body}`,
        tree: qualified ? v.collection_tree_digest : null, revision: qualified ? v.resolved_revision : null,
        origin: qualified ? sourceKey(v) : null,
      };
      entries.set(key, { name, target, side });
    }
  }
  return { doc, frame, entries };
}

function difference(left, right, key) {
  if (left?.[key] == null || right?.[key] == null) return 'unknown';
  if (key !== 'body' && left.origin !== right.origin) return 'unknown';
  return left[key] === right[key] ? 'same' : 'different';
}

export function compareReports(earlier, later) {
  const a = observation(earlier);
  const b = observation(later);
  const before = a.frame;
  const after = b.frame;
  requireFact(before.generation !== after.generation && Date.parse(before.at) < Date.parse(after.at),
    'expected_distinct_reports_in_time_order');
  const active = new Set(after.agents);
  const commonAgents = before.agents.filter((id) => active.has(id));
  const keys = new Set([...a.entries.keys(), ...b.entries.keys()]);
  const rows = [...keys].sort(compareText).map((key) => {
    const first = a.entries.get(key);
    const second = b.entries.get(key);
    const { name, target } = first ?? second;
    const left = first?.side ?? null;
    const right = second?.side ?? null;
    const delta = {};
    for (const axis of ['body', 'tree', 'revision']) delta[axis] = difference(left, right, axis);
    return { name, target, left, right, delta };
  });
  const comparison = { schema: 'panorama-comparison.v1', before, after, commonAgents, rows };
  return { comparison, reports: [a.doc, b.doc] };
}

export function readComparison(before, after) {
  const limit = 64 * 1024 * 1024;
  return compareReports(readBounded(before, limit), readBounded(after, limit));
}

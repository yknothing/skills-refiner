import test from 'node:test';
import { renderComparisonHtml } from '../lib/panorama-html.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compareReports, readComparison } from '../lib/panorama-compare.mjs';

const body = '1'.repeat(64);
const tree = 'sha256:' + '2'.repeat(64);
const bytes = (doc) => Buffer.from(JSON.stringify(doc));
function entry(name, target = '/library/' + name, changes = {}) {
  const variant = {
    qualification: 'source_qualified', repository_id: 'org/repo', collection_id: 'set',
    source_path: name, canonical_target: target, canonical_targets: [target],
    content_fingerprint: body, collection_tree_digest: tree, resolved_revision: 'v1', ...changes,
  };
  return { identity: { name, variants: [variant] } };
}

function doc(day, entries = [entry('demo')]) {
  return {
    schema_version: 'skills-refiner.panorama.v2', generation_id: 'gen-' + day,
    generated_at: `2026-03-0${day}T12:00:00.000Z`, collectors: { status: 'COMPLETE' },
    agents: [{ id: 'a', present: true }, { id: 'b', present: false }], entries,
  };
}

const run = (a, b) => compareReports(bytes(a), bytes(b)).comparison;

test('preserve the three independent axes across reordered input and partial scope', () => {
  const old = doc(1, [entry('text'), entry('tree'), entry('revision'), entry('origin')]);
  const next = doc(2, [
    entry('origin', undefined, { repository_id: 'other/repo' }),
    entry('tree', undefined, { collection_tree_digest: 'sha256:' + 'a'.repeat(64) }),
    entry('revision', undefined, { resolved_revision: 'v2' }),
    entry('text', undefined, { content_fingerprint: 'a'.repeat(64) }),
  ]);
  next.agents.push({ id: 'c', present: true });
  next.collectors.status = 'DEGRADED';
  const c = run(old, next);
  assert.equal(c.schema, 'panorama-comparison.v1');
  assert.deepEqual(c.commonAgents, ['a']);
  assert.equal(c.after.collector, 'DEGRADED');
  assert.deepEqual(c.rows.map((r) => [r.name, ...Object.values(r.delta)]), [
    ['origin', 'same', 'unknown', 'unknown'], ['revision', 'same', 'same', 'different'],
    ['text', 'different', 'same', 'same'], ['tree', 'same', 'different', 'same'],
  ]);
  assert.equal(c.rows[0].left.ref, '/entries/3/identity/variants/0');
  assert.equal(c.rows[0].right.ref, '/entries/0/identity/variants/0');
  assert.doesNotMatch(JSON.stringify(c), /library|org\/repo|runtime_qualified|apply/u);
});

test('shared targets, variants, missing observations and unqualified sources stay distinct', () => {
  const a = entry('alias', '/shared');
  a.identity.variants.push(entry('alias', '/independent').identity.variants[0]);
  const b = entry('second', '/shared', { qualification: 'path_qualified', content_fingerprint: null });
  const c = run(doc(1, [a, b]), doc(2, [b, entry('alias', '/shared'), entry('new')]));
  assert.equal(c.rows.length, 4);
  assert.equal(new Set(c.rows.map((r) => r.target)).size, 3);
  assert.equal(c.rows.filter((r) => r.left && r.right).length, 2);
  assert.equal(c.rows.filter((r) => Object.values(r.delta).every((d) => d === 'unknown')).length, 3);
  const side = c.rows.find((r) => r.name === 'second').left;
  for (const k of ['tree', 'revision', 'origin', 'body']) assert.equal(side[k], null);
});

test('v1 source tuple matches the independent Unicode contract vector', () => {
  const d = [entry('文😀')];
  assert.equal(run(doc(1, d), doc(2, d)).rows[0].left.origin,
    'sha256:4666b4006863db32678f809c4a2c9628973af03522b11ef946db5d0bc0b67c5f');
});

test('union of two unequal synthetic reports includes every key exactly once', () => {
  const entries = Array.from({ length: 373 }, (_, n) => entry('fixture-' + n));
  const c = run(doc(1, entries.slice(0, 231)), doc(2, entries.slice(17)));
  assert.equal(c.rows.length, 373);
  assert.equal(c.rows.filter((r) => r.left && r.right).length, 214);
  assert.equal(c.rows.filter((r) => !r.right).length, 17);
  assert.equal(c.rows.filter((r) => !r.left).length, 142);
});

test('reject invalid or ambiguous reports without consulting any installation', () => {
  const bad = [
    (d) => { d.generation_id = 'gen-1'; }, (d) => { d.generated_at = doc(1).generated_at; },
    (d) => { d.generated_at = '2026-02-30T00:00:00Z'; }, (d) => { d.schema_version = 'v3'; },
    (d) => { d.entries.push(entry('demo')); }, (d) => { d.agents.push(d.agents[0]); },
    (d) => { d.entries[0].identity.variants = []; }, (d) => { d.collectors.status = 'PASS'; },
    (_, v) => { v.canonical_targets.push('/another'); }, (_, v) => { v.content_fingerprint = 'unknown'; },
    (_, v) => { v.repository_id = null; }, (_, v) => { v.collection_tree_digest = 'invalid'; },
    (_, v) => { v.canonical_target = v.canonical_targets[0] = '/a/../b'; },
  ];
  for (const change of bad) {
    const later = doc(2);
    change(later, later.entries[0].identity.variants[0]);
    assert.throws(() => run(doc(1), later));
  }
  assert.throws(() => run(doc(2), doc(1)), /time_order/u);
  const duplicate = JSON.stringify(doc(1)).replace('"id":"a"', '"id":"b","\\u0069d":"a"');
  assert.throws(() => compareReports(Buffer.from(duplicate), bytes(doc(2))), /duplicate_report_key/u);
  assert.throws(() => compareReports(Buffer.from([255]), bytes(doc(2))), /invalid_report_json/u);
  const deep = '['.repeat(65) + ']'.repeat(65);
  assert.throws(() => compareReports(Buffer.from(deep), bytes(doc(2))), /depth_limit/u);
});

test('bounded input refuses links, directories and oversized files', () => {
  const root = mkdtempSync(join(tmpdir(), 'panorama-compare-'));
  try {
    const a = join(root, 'a');
    const b = join(root, 'b');
    writeFileSync(a, bytes(doc(1)));
    writeFileSync(b, bytes(doc(2)));
    assert.deepEqual(readComparison(a, b).comparison, run(doc(1), doc(2)));
    symlinkSync(a, join(root, 'link'));
    assert.throws(() => readComparison(join(root, 'link'), b));
    assert.throws(() => readComparison(root, b));
    truncateSync(a, 64 * 1024 * 1024 + 1);
    assert.throws(() => readComparison(a, b), /file_limit/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('offline page binds both sides, groups targets and escapes untrusted fields', () => {
  const hostile = '</script><img src=x> {{TITLE}}';
  const old = doc(1, [entry('one', '/shared'), entry('two', '/shared'), entry('other', '/old')]);
  const next = doc(2, [entry('other', '/new'), entry('one', '/shared', { resolved_revision: 'v2' }),
    entry('two', '/shared', { observed_paths: [hostile], observed_locations: ['.test'] })]);
  next.agents[0].location = '.test';
  old.entries[2].projected = { a: { present: true, canonical_target: '/old' } };
  next.entries[0].projected = { a: { present: true, canonical_target: '/new' } };
  next.collectors.status = 'DEGRADED';
  const paired = compareReports(bytes(old), bytes(next));
  const output = renderComparisonHtml(paired);
  assert.equal((output.match(/data-entry-link /gu) ?? []).length, 3);
  assert.equal((output.match(/data-entry-detail>/gu) ?? []).length, 3);
  assert.match(output, /one、two/u);
  assert.match(output, /仅修订不同/u);
  assert.equal((output.match(/a · \/old → \/new/gu) ?? []).length, 2);
  assert.match(output, /入口变化 · 2/u);
  assert.match(output, /采集不完整/u);
  assert.match(output, /&lt;img src=x&gt; \{\{TITLE\}\}/u);
  assert.doesNotMatch(output, /<img|unsafe-inline/u);
  assert.match(output, /data-agents="\[&quot;a&quot;\]"/u);
  assert.deepEqual(JSON.parse(output.match(/id="report-data" type="application\/json">([\s\S]*?)<\/script>/u)[1]),
    paired.comparison);
});

test('retired collections and stale host observations remain distinct from installation evidence', () => {
  const next = doc(2, []);
  next.managed_collections = [{ collection_id: 'set', status: 'RETIRED' }];
  next.runtime_truth_matrix = { adapters: { a: { catalog: { evidence_status: 'STALE' } } } };
  const page = renderComparisonHtml(compareReports(bytes(doc(1)), bytes(next)));
  assert.match(page, /已退役 · 单侧观察/u);
  assert.match(page, /不恢复旧入口/u);
  assert.match(page, /STALE/u);
  assert.match(page, /本次未观察到此名称与目标/u);
});

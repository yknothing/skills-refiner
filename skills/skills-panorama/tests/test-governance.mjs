import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { auditSelections, compareInventory, governanceSnapshot } from '../lib/panorama-governance.mjs';
import { parseArgv } from '../lib/panorama-cli.mjs';

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'governance-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.agents/skills/demo');
  const entry = join(home, '.config/opencode/skills/demo');
  for (const d of [dir, join(home, '.config/opencode/skills'), join(home, 'library/skills')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: sample\n---\n');
  writeFileSync(join(dir, 'helper.js'), 'a');
  symlinkSync(dir, entry);
  symlinkSync(dir, join(home, 'library/skills/demo'));
  const library = join(home, 'library.json');
  writeFileSync(library, JSON.stringify({ mcp: [{ token: 'NEVER_PRINT' }], skills: [
    { name: 'demo', agents: ['opencode', 'not-a-host'], from: 'vendor/demo' },
  ] }));
  const scan = { topology: { '.agents/skills': {}, '.config/opencode/skills': {} }, entries: [
    { entry_path: dir, entry_kind: 'directory', name: 'demo', canonical_dir: dir },
    { entry_path: entry, entry_kind: 'symlink', raw_link_target: dir, name: 'demo', canonical_dir: dir },
  ] };
  const origin = { observed_path: dir, source: { repository_id: 'owner/skills' },
    evidence_state: { source: 'receipt_declared' }, version: { value: '1.0' } };
  const doc = { collectors: { status: 'COMPLETE' }, entries: [
    { provenance_lifecycle: { variants: [{ observations: [origin] }] } },
  ] };
  const snapshot = () => governanceSnapshot({ doc, scan, home, library });
  return { dir, home, entry, library, snapshot, origin, doc, scan };
}

test('full scope is explicit and never silently accepts a partial agent list', () => {
  assert.equal(parseArgv([]).governance, undefined);
  assert.equal(parseArgv(['--baseline', 'before.json']).agents, 'all');
  assert.equal(parseArgv(['--governance', '--skip-provenance-tree']).skipProvenanceTree, false);
  assert.throws(() => parseArgv(['--agents', 'codex', '--governance']));
  assert.throws(() => parseArgv(['--magpie-library']));
  assert.throws(() => parseArgv(['--governance', '--share']));
  assert.throws(() => parseArgv(['--governance', '--copy-cwd']));
  assert.equal(parseArgv(['--baseline', 'latest.json']).stdoutOnly, true);
});

test('one shared bundle, two observations, declarations do not invent a revision', (t) => {
  const { snapshot, dir, origin } = fixture(t);
  const a = snapshot();
  assert.equal(a.physical_trees, 1);
  assert.equal(a.items.length, 2);
  assert.equal(a.items[1].source, 'owner/skills');
  assert.equal(a.items[1].revision, null);
  assert.equal(a.items[1].evidence, 'receipt_declared');
  assert.equal(a.selections.find((s) => s.agent === 'opencode').state, 'same_target');
  assert.equal(a.selections.find((s) => s.agent === 'not-a-host').state, 'unmapped');
  assert.equal(JSON.stringify(a).includes('NEVER_PRINT'), false);
  assert.equal(compareInventory(a, snapshot()).status, 'unchanged');
  writeFileSync(join(dir, 'helper.js'), 'b');
  const diff = compareInventory(a, snapshot());
  assert.equal(diff.status, 'changed');
  assert.deepEqual(diff.changes.map((c) => c.fields), [['tree_sha256'], ['tree_sha256']]);
  origin.version.value = '2.0';
  assert.ok(compareInventory(a, snapshot()).changes.every((c) => c.fields.includes('version')));
});

test('scope loss, stale observations and child links do not establish a clean comparison', (t) => {
  const { snapshot, scan, dir, entry } = fixture(t);
  const a = snapshot();
  unlinkSync(entry);
  assert.equal(snapshot().complete, false);
  scan.entries.pop();
  delete scan.topology['.config/opencode/skills'];
  const diff = compareInventory(a, snapshot());
  assert.equal(diff.status, 'incomplete');
  assert.deepEqual(diff.changes[0].fields, ['not_observed']);
  symlinkSync('/dev/null', join(dir, 'nested'));
  assert.equal(snapshot().gaps[0].reason, 'unsupported_tree_entry');
  assert.throws(() => compareInventory({ ...a, items: [a.items[0], a.items[0]] }, a));
});

test('manager selections never imply installation and reject unsafe names', (t) => {
  const { snapshot, library, entry } = fixture(t);
  const old = snapshot();
  unlinkSync(entry);
  assert.equal(snapshot().selections.find((s) => s.agent === 'opencode').state, 'unresolved');
  writeFileSync(library, '{"skills":[]}');
  assert.equal(compareInventory(old, snapshot()).selection_changed, true);
  writeFileSync(library, '{"skills":[{"name":"../escape","agents":["codex"]}]}');
  assert.throws(snapshot, /invalid_magpie_selection/);
});

test('explicit plugin files and stale receipts stay separate from global source claims', (t) => {
  const { home, doc, scan, dir } = fixture(t);
  const path = join(home, '.claude/plugins/cache/main/acme/1.2/skills/plugin');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), 'plugin');
  const supplementFile = join(home, 'supplement.json');
  writeFileSync(supplementFile, JSON.stringify([{ scope: 'plugin', path }]));
  const writeLock = (source) => writeFileSync(join(home, '.agents/.skill-lock.json'), JSON.stringify({
    version: 3, skills: { demo: { source }, absent: { source: 'https://secret.invalid/?token=no' } },
  }));
  writeLock('org/one');
  const run = () => governanceSnapshot({ doc, scan, home, supplementFile });
  const a = run();
  assert.equal(a.items.length, 3);
  assert.equal(a.items.find((e) => e.path === path).source, null);
  assert.equal(a.items.find((e) => e.path === path).cache.label, '1.2');
  assert.equal(a.items.find((e) => e.path === dir).evidence, 'receipt_declared');
  assert.equal(a.receipt.records[1].state, 'no_direct_entry');
  assert.equal(a.receipt.records[1].source, null);
  writeLock('org/two');
  assert.equal(compareInventory(a, run()).receipt_changed, true);
  unlinkSync(join(path, 'SKILL.md'));
  assert.equal(compareInventory(a, run()).status, 'incomplete');
  writeFileSync(supplementFile, '[{"scope":"plugin","path":"../escape"}]');
  assert.throws(run, /invalid_supplement/);
});

test('a project pin binds bytes only and never replaces the observed origin', (t) => {
  const { home, doc, scan } = fixture(t);
  const path = join(home, 'project');
  mkdirSync(path);
  writeFileSync(join(path, 'SKILL.md'), 'original');
  const supplementFile = join(home, 'supplement.json');
  const run = () => governanceSnapshot({ doc, scan, home, supplementFile });
  const save = (pin) => writeFileSync(supplementFile, JSON.stringify([{ scope: 'project', path, pin }]));
  save();
  const first = run();
  const pin = { repository_id: 'org/repo', revision: '1'.repeat(40), source_path: 'project',
    tree_sha256: first.items.find((x) => x.path === path).tree_sha256 };
  save(pin);
  const current = run();
  assert.equal(compareInventory(first, current).status, 'changed');
  assert.equal(current.matched_pins, 1);
  const item = current.items.find((x) => x.path === path);
  assert.equal(item.revision, null);
  assert.equal(item.source, null);
  writeFileSync(join(path, 'helper'), 'extra');
  assert.equal(run().mismatched_pins, 1);
  save({ ...pin, source_path: '../project' });
  assert.throws(run, /invalid_project_pin/);
});

test('selection policy checks native path, host, name and bundle independently', () => {
  const pin = { agent: 'a', name: 'demo', target: '/one', tree_sha256: 'a'.repeat(64) };
  const item = { ...pin, path: '/link' };
  const alternate = { ...item, path: '/two', target: '/two' };
  const items = [item, alternate, { ...item, path: '/one' }];
  const row = { agent: 'a', name: 'demo', path: '/link' };
  const status = (...rows) => auditSelections(items, [pin], rows).results[0].state;
  assert.equal(status(row, { ...row, path: '/one' }), 'catalog_match');
  assert.equal(status({ ...row, agent: 'b' }), 'unobserved');
  assert.equal(status({ ...row, path: '/two' }), 'different_target');
  assert.equal(status(row, { ...row, path: '/two' }), 'ambiguous');
  assert.equal(status(row, { ...row, path: null }), 'unresolved');
  assert.equal(status({ ...row, path: '/missing' }), 'unresolved');
  assert.equal(auditSelections([{ ...item, name: 'other' }], [pin], [row]).review, 1);
  assert.equal(auditSelections([{ ...item, tree_sha256: 'b'.repeat(64) }], [pin], [row]).results[0].state, 'content_drift');
  const b = { ...row, agent: 'b', path: '/two' };
  assert.equal(auditSelections(items, [pin, { ...pin, agent: 'b', target: '/two' }], [row, b]).review, 0);
  assert.equal(auditSelections(items, [pin], [row, b, b]).unpinned.length, 1);
  assert.throws(() => auditSelections(items, [pin, pin]));
  assert.throws(() => auditSelections(items, [{ ...pin, target: '/one/../two' }]));
  assert.throws(() => auditSelections(items, [{ ...pin, tree_sha256: '' }]));
});

test('private selection inputs use inventory evidence without reading supplied skill paths', (t) => {
  const { home, entry, dir, snapshot, doc, scan } = fixture(t);
  const selectionFile = join(home, 'policy.json');
  const catalogFile = join(home, 'observations.json');
  const rule = { agent: 'cli', name: 'demo', target: dir, tree_sha256: snapshot().items[0].tree_sha256 };
  writeFileSync(selectionFile, JSON.stringify([rule]));
  writeFileSync(catalogFile, JSON.stringify([{ agent: 'cli', name: 'demo', path: entry }]));
  const args = ['--selection-policy', selectionFile, '--observed-catalog', catalogFile];
  const opts = parseArgv(args);
  assert.ok(opts.governance && opts.stdoutOnly);
  assert.throws(() => parseArgv([...args, '--share']));
  assert.throws(() => parseArgv(args.slice(2)));
  const audit = () => governanceSnapshot({ doc, scan, home, ...opts }).selection_audit;
  assert.equal(audit().review, 0);
  writeFileSync(join(dir, 'helper.js'), 'changed');
  assert.equal(audit().results[0].state, 'content_drift');
});

test('local collection pins require a complete physical set and the unchanged managed index', (t) => {
  const { home, scan, doc } = fixture(t);
  const root = join(home, '.agents/skills/bundle');
  const path = join(root, 'gateway');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), '---\nname: gateway\ndescription: sample\n---\n');
  const index = JSON.stringify({ collection_id: 'bundle', members: [{ name: 'gateway' }] });
  writeFileSync(join(root, 'INDEX.json'), index);
  const supplementFile = join(home, 'supplement.json');
  const run = () => governanceSnapshot({ doc, scan, home, supplementFile });
  const save = (pin) => writeFileSync(supplementFile, JSON.stringify([{ scope: 'collection', path, pin }]));
  save();
  const pin = { repository_id: 'org/repo', revision: 'c'.repeat(40), source_path: 'skills/router',
    index_sha256: createHash('sha256').update(index).digest('hex'),
    tree_sha256: run().items.find((x) => x.path === path).tree_sha256 };
  save(pin);
  assert.equal(run().items.find((x) => x.path === path).local_pin.state, 'matched');
  assert.equal(run().items.find((x) => x.path === path).revision, null);
  const partial = JSON.stringify({ collection_id: 'bundle', members: [{ name: 'gateway' }, { name: 'missing' }] });
  writeFileSync(join(root, 'INDEX.json'), partial);
  save({ ...pin, index_sha256: createHash('sha256').update(partial).digest('hex') });
  assert.equal(run().mismatched_pins, 1);
  save(pin);
  writeFileSync(join(root, 'INDEX.json'), index + ' ');
  assert.equal(run().mismatched_pins, 1);
  writeFileSync(join(root, 'INDEX.json'), index);
  writeFileSync(join(path, 'helper.js'), 'edit');
  assert.equal(run().mismatched_pins, 1);
  save({ ...pin, source_path: '../escape' });
  assert.throws(run);
  save({ ...pin, index_sha256: undefined });
  assert.throws(run);
});

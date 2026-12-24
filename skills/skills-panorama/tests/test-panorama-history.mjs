import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runtimeDeploymentDigest } from '../../skill-hygiene/lib/runtime-profile.mjs';
import { sha256 } from '../../skill-hygiene/lib/runtime-evidence.mjs';
import { adoption, memberLookup } from '../lib/panorama-adoption.mjs';
import { computeTreeDigest } from '../../skill-hygiene/lib/collection-tree.mjs';
import { buildHistory } from '../lib/panorama-history.mjs';
import { readHistoryInputs } from '../lib/panorama-history-input.mjs';
import { renderHistoryHtml } from '../lib/panorama-history-html.mjs';
import { parseArgv } from '../lib/panorama-cli.mjs';

// Exercise the join on small decoded records. The production reader additionally
// checks the controller journal, probe envelope, collection contracts and hashes.
const time = (n) => `2026-02-01T00:00:${String(n).padStart(2, '0')}.000Z`;
const file = '/fixture/.agents/skills/set/tool/SKILL.md';
const artifacts = [{
  collection_id: 'set', operation_id: 'op', resolved_revision: 'rev', artifact_digest: 'tree',
  index_digest: 'index', member_set_digest: 'members',
}];
function fixture() {
  const links = [{ name: 'tool', target_directory: '/fixture/.agents/skills/set/tool', before: 'exact' }];
  const plan = {
    home: '/fixture', profile_id: 'default', operation_id: 'one', generated_at: time(4),
    policy_digest: 'policy', policy_path: '/policy',
    deployment_digest: runtimeDeploymentDigest('default', 'policy', artifacts, 'block', links),
    bindings: { codex_root_inventory_digest: 'root', claude_root_inventory_digest: 'root' },
    codex: { managed_block_digest: 'block', config_target_digest: 'config', disabled_paths: ['/fixture/.agents/skills/set/other/SKILL.md'] },
    claude: { links }, control: { active_before_operation_id: null },
  };
  const release = {
    collection: 'set', operation: 'op', state: 'COMMITTED', committedAt: time(1),
    members: ['tool', 'other'], revision: 'rev', artifact: 'tree',
  };
  return {
    profiles: [{ plan, active: { activated_at: time(5) }, operation: { state: 'COMMITTED', updated_at: time(6) } }],
    releases: new Map([['op', release]]), evidence: [],
  };
}

function probe(agent, t) {
  return {
    schema_version: 'skills-refiner.runtime-evidence.v2', observed_at: time(t), evidence_id: agent + t,
    probe: { adapter_id: agent, runtime_build: 'build', cwd: '/work', session_kind: 'native' },
    probe_result: { decoding: { outcome: 'parsed' }, execution: { outcome: 'exit_zero', failure_class: 'none' } },
    artifact_binding: { collections: structuredClone(artifacts) },
    deployment_binding: { policy_path: '/policy', policy_digest: 'policy', profile_id: 'default',
      root_inventory_digest: 'root', runtime_config_digest: 'config' },
    observations: { catalog: {
      probe_outcome: 'pass', identity_capability: agent === 'codex' ? 'canonical_path' : 'name_only',
      policy_conformance: 'pass', expected_names: ['tool'], managed_universe: ['tool', 'other'],
      observed_names: ['tool', 'unmanaged'], ambiguous_expected_names: [],
      observed_managed_entities: agent === 'codex' ? [{ name: 'tool', canonical_path: file, match_status: 'matched' }] : [],
    } },
  };
}

const host = (input, agent = 'codex') => buildHistory(input).operations[0].hosts.find((h) => h.agent === agent);

test('match only committed versions, separate disabled paths, planned links and observer policy', () => {
  const input = fixture();
  input.evidence = ['codex', 'claude', 'cursor'].map((a) => probe(a, 7));
  assert.equal(host(input).first, 'path_match');
  assert.deepEqual(host(input).attempts[0].observed, ['tool']);
  assert.equal(host(input, 'claude').first, 'name_only');
  assert.equal(host(input, 'cursor').basis, 'observed_policy');
  assert.equal(host(input, 'cursor').first, 'name_only');
  input.releases.get('op').state = 'ROLLED_BACK';
  assert.equal(host(input).first, 'unbound');
  assert.equal(host(input).attempts[0].missing, null);
});

test('invalidating any deployment binding prevents a positive match', () => {
  const input = fixture();
  for (const change of [
    (e) => { e.deployment_binding.policy_digest = 'other'; },
    (e) => { e.deployment_binding.profile_id = 'other'; },
    (e) => { e.deployment_binding.runtime_config_digest = 'other'; },
    (e) => { e.deployment_binding.root_inventory_digest = 'other'; },
    (e) => { e.artifact_binding.collections[0].resolved_revision = 'wrong'; },
    (e) => { e.artifact_binding.collections[0].index_digest = 'other'; },
    (e) => { e.observations.catalog.expected_names = ['other']; },
  ]) {
    const e = probe('codex', 7);
    change(e);
    input.evidence = [e];
    assert.equal(host(input).last, 'unbound');
  }
});

test('first failure, later name-only nonzero and changed working directory remain visible', () => {
  const input = fixture();
  const first = probe('claude', 7);
  first.probe_result.execution = { outcome: 'spawn_error', failure_class: 'timeout' };
  first.observations.catalog.probe_outcome = 'blocked';
  const last = probe('claude', 8);
  last.probe_result.execution.outcome = 'exit_nonzero';
  const prior = probe('claude', 3);
  prior.probe.cwd = '/another';
  input.evidence = [last, first, prior];
  const h = host(input, 'claude');
  assert.equal(h.first, 'blocked');
  assert.equal(h.last, 'name_only');
  assert.equal(h.attempts[0].observed, null);
  assert.equal(h.attempts[1].execution, 'exit_nonzero');
  assert.equal(h.attempts[1].changes, null);
  prior.probe.cwd = '/work';
  prior.observations.catalog.observed_names = ['other'];
  assert.deepEqual(host(input, 'claude').attempts[1].changes.noLongerSeen, ['other']);
  assert.equal(host(input, 'cursor').first, 'missing');
});

test('same name with wrong path and reappearing retired members cannot pass', () => {
  const input = fixture();
  const e = probe('codex', 10);
  input.evidence = [e];
  e.observations.catalog.observed_managed_entities[0].canonical_path = '/wrong';
  assert.equal(host(input).first, 'review');
  assert.deepEqual(host(input).attempts[0].wrongPath, ['tool']);
  e.observations.catalog.observed_names = ['retired'];
  e.observations.catalog.managed_universe.push('retired');
  e.deployment_binding.retired_collections = ['retired'];
  const t = host(input).attempts[0];
  assert.deepEqual(t.missing, ['tool']);
  assert.deepEqual(t.extra, ['retired']);
  assert.deepEqual(t.retired, ['retired']);
});

test('cut at activation, exclude in-flight and legacy observations, reject broken chronology', () => {
  const input = fixture();
  const next = structuredClone(input.profiles[0]);
  Object.assign(next.plan, { operation_id: 'two', generated_at: time(9), control: { active_before_operation_id: 'one' } });
  next.active.activated_at = time(10);
  next.operation.updated_at = time(11);
  input.profiles.push(next);
  input.evidence = [6, 7, 10, 11, 12, 13].map((t) => probe('codex', t));
  input.evidence.at(-1).schema_version = 'skills-refiner.runtime-evidence.v1';
  const r = buildHistory(input);
  assert.deepEqual(r.operations.map((o) => o.hosts[0].attempts.map((v) => v.at)), [[time(7)], [time(12)]]);
  assert.equal(r.unassigned.length, 4);
  next.plan.control.active_before_operation_id = 'missing';
  assert.throws(() => buildHistory(input), /broken_profile_chain/u);
  next.active = null;
  next.operation.state = 'UNDONE';
  assert.equal(buildHistory(input).operations[1].hosts[0].first, 'inactive');
});

test('standalone and mirror catalogs cannot satisfy profile checks or supply active revisions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'history-')));
  try {
    const name = 'demo-mirror-catalog.json';
    const bytes = JSON.stringify({ host: 'demo-mirror', rows: [{ name: 'tool' }, { name: 'skip', enabled: false }] });
    const file = join(root, name);
    writeFileSync(file, bytes);
    writeFileSync(join(root, 'SHA256SUMS'), `${sha256(bytes).slice(7)}  ${name}\n`);
    const history = buildHistory(readHistoryInputs(root, [root]));
    assert.equal(history.operations.length, 0);
    assert.equal(history.archives[0].count, 1);
    assert.equal(history.archives[0].scope, 'mirror');
    assert.deepEqual(history.archives[0].candidates, []);
    writeFileSync(file, bytes + ' ');
    assert.throws(() => readHistoryInputs(root, [root]), /archive_hash_mismatch/u);
    symlinkSync(root, join(root, 'alias'));
    assert.throws(() => readHistoryInputs(root, [join(root, 'alias')]), /unsafe_history_directory/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function replay(name, data) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'history-')));
  try {
    const bytes = JSON.stringify(data);
    writeFileSync(join(root, name), bytes);
    writeFileSync(join(root, 'SHA256SUMS'), `${sha256(bytes).slice(7)}  ${name}\n`);
    return buildHistory(readHistoryInputs(root, [root]));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('blocked discovery is unknown, a native menu does not bind a deployment', () => {
  const doc = {
    schema_version: 'skills-refiner.native-catalog.v1', source: 'native_skills_menu', host: 'cursor',
    cwd: '/work', at: time(8), build: 'test', outcome: 'blocked', rows: [], menu: { rows: 0, rejected: [] },
    probe_result: { execution: { outcome: 'exit_nonzero', exit_code: 20 },
      decoding: { outcome: 'invalid', error_code: 'menu_login_required' } },
    binding: 'unbound', body_access: 'unverified', usage: 'unverified',
  };
  const read = () => replay('cursor-catalog.json', doc);
  assert.equal(read().archives[0].count, null);
  assert.match(renderHistoryHtml(read()), /等待登录/u);
  doc.rows = [{ name: 'test' }];
  assert.throws(read, /invalid_native_catalog/u);
  doc.outcome = 'pass';
  doc.probe_result = { execution: { outcome: 'exit_zero', exit_code: 0 }, decoding: { outcome: 'parsed' } };
  doc.menu.rows = 2;
  assert.equal(read().archives[0].count, 1);
  assert.equal(read().operations.length, 0);
  doc.usage = 'invoked';
  assert.throws(read, /invalid_native_catalog/u);
});

test('isolated attempts count once and do not promote body access to task usage', () => {
  const sample = { body: true, marker: true };
  const history = replay('claude-isolated-body.json', {
    method: 'native explicit invocation with local rejecting endpoint',
    sha256: 'a'.repeat(64), responses: [sample, sample], exit: 1,
  });
  assert.equal(history.bodies.length, 1);
  assert.equal(history.bodies[0].body, 'observed');
  assert.equal(history.bodies[0].usage, 'unverified');
  assert.equal(history.invocations.length, 0);
  assert.match(renderHistoryHtml(history), /隔离显式调用/u);
  assert.throws(() => replay('pi-body.json', [{ full: true, name: 'x' }]), /invalid_body_digest/u);
});

test('Skill tool results must match the session, workspace, call and order', () => {
  const read = (...events) => replay('claude-skill-events.json', events);
  const start = { sessionId: 'private-id', cwd: '/work', timestamp: time(5), type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Skill', id: 'call', input: { skill: 'tool' } }] } };
  const block = { type: 'tool_result', tool_use_id: 'call', is_error: false };
  const end = { ...start, timestamp: time(6), type: 'user', message: { content: [block] } };
  const ok = read(start, end);
  assert.equal(ok.invocations[0].usage, 'invoked');
  assert.equal(ok.bodies.length, 0);
  assert.doesNotMatch(renderHistoryHtml(ok), /private-id/u);
  assert.equal(read(start).invocations[0].usage, 'requested');
  for (const patch of [{ sessionId: 'other' }, { cwd: '/other' }, { timestamp: time(4) }]) {
    assert.throws(() => read(start, { ...end, ...patch }), /unmatched_skill_result/u);
  }
  assert.throws(() => read(start, end, end), /unmatched_skill_result/u);
  block.tool_use_id = 'wrong';
  assert.throws(() => read(start, end), /unmatched_skill_result/u);
  block.tool_use_id = 'call';
  block.is_error = true;
  const failed = read(start, end);
  assert.equal(failed.invocations[0].usage, 'failed');
  assert.throws(() => buildHistory({ ...fixture(), invocations: [...ok.invocations, ...failed.invocations] }),
    /contradictory_skill_events/u);
});

test('workspace tool events keep read ranges separate from native invocations', () => {
  const read = { id: 'b'.repeat(64), host: 'cursor', name: 'example', kind: 'partial_read', at: null, digest: 'c'.repeat(64) };
  const call = { ...read, host: 'opencode', id: 'd'.repeat(64), kind: 'invoked', at: time(2), completed: time(3) };
  const doc = { schema: 'skills-refiner.workspace-usage.v1', cwd: '/work',
    coverage: { cursor: 'observed', opencode: 'observed', codex: 'partial' }, events: [read, call] };
  const run = () => replay('workspace-usage.json', doc);
  const report = run();
  assert.equal(report.invocations.length, 1);
  assert.equal(report.bodies[0].usage, 'unverified');
  assert.equal(report.operations.length, 0);
  assert.match(renderHistoryHtml(report), /限行或分段读取/u);
  assert.match(renderHistoryHtml(report), /覆盖不完整/u);
  read.kind = 'invoked';
  assert.throws(run, /invalid_usage_event/u);
  read.kind = 'read';
  call.completed = time(1);
  assert.throws(run, /invalid_usage_event/u);
  call.completed = time(3);
  call.digest = null;
  assert.throws(run, /invalid_usage_event/u);
});

test('Droid requires an activation digest and only Codex accepts an exact leading read', () => {
  const row = { host: 'droid', name: 'example', kind: 'invoked', id: 'c'.repeat(64),
    at: time(1), completed: time(2), digest: 'f'.repeat(64) };
  const doc = { schema: 'skills-refiner.workspace-usage.v1', cwd: '/work', coverage: { droid: 'observed' }, events: [row] };
  const run = () => replay('workspace-usage.json', doc);
  const older = run().invocations[0];
  assert.equal(older.host, 'droid');
  row.activation = { path_sha256: 'a'.repeat(64), body_sha256: 'invalid' };
  assert.throws(run, /invalid_activation/u);
  row.activation.body_sha256 = 'b'.repeat(64);
  const newer = run().invocations[0];
  const merge = (...invocations) => buildHistory({ ...fixture(), invocations }).invocations;
  for (const events of [[older, newer], [newer, older]]) {
    const calls = merge(...events);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].activation, row.activation);
  }
  assert.throws(() => merge(newer, { ...newer, activation: { ...row.activation, body_sha256: 'e'.repeat(64) } }),
    /contradictory_skill_events/u);
  delete row.activation;
  row.digest = null;
  assert.throws(run, /invalid_usage_event/u);
  Object.assign(row, { digest: 'd'.repeat(64), kind: 'matched_read', completed: null });
  assert.throws(run, /invalid_usage_event/u);
  row.host = 'codex';
  doc.coverage = { codex: 'observed' };
  const report = run();
  assert.equal(report.invocations.length, 0);
  assert.match(renderHistoryHtml(report), /首条读取与指定文件全文一致/u);
});

test('verify member bytes, projection, historical window and reuse across releases', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'history-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = { ...fixture().releases.get('op'), createdAt: time(0), activatedAt: time(1),
    committedAt: time(2), artifact: sha256('artifact') };
  const dir = join(home, '.agents/skill-control/collections/set/artifacts', v.artifact.slice(7), 'repo/skills/tool');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: tool\n---\nFull instructions\n');
  const member = { name: 'tool', source_path: 'skills/tool', tree_digest: computeTreeDigest(dir, assert.fail) };
  const plan = { source: { members: [member] }, target: { exposure: { name: 'set', type: 'collection' } },
    agent_roots: [{ agent: 'factory', root: join(home, '.factory/skills') }] };
  const plans = new Map([['op', plan], ['new', plan]]);
  const lookup = () => memberLookup(home, plans, readFileSync);
  const activation = { path_sha256: sha256(join(home, '.factory/skills/set/tool/SKILL.md')).slice(7),
    body_sha256: sha256('Full instructions').slice(7) };
  const call = { host: 'droid', name: 'tool', usage: 'invoked', at: time(4), completed: time(5), activation };
  const next = { ...v, operation: 'new', revision: 'next', createdAt: time(6), activatedAt: time(7), committedAt: time(8) };
  const compare = (overrides = {}, versions = [v, next]) => adoption({ ...call, ...overrides }, versions, lookup());
  assert.deepEqual(compare(), { status: 'body_match', collection: 'set', revision: 'rev', operation: 'op', shared: true });
  assert.equal(compare({ at: time(2) }).status, 'outside_window');
  assert.equal(compare({ completed: time(6) }).status, 'outside_window');
  assert.equal(compare({ at: time(9), completed: time(10) }, [v, { ...next, state: 'RESTORED' }]).status, 'outside_window');
  assert.equal(compare({ activation: { ...activation, path_sha256: 'a'.repeat(64) } }).status, 'other_path');
  assert.equal(compare({ activation: { ...activation, body_sha256: 'b'.repeat(64) } }).status, 'different_body');
  assert.equal(compare({ usage: 'failed' }).status, 'not_successful');
  assert.equal(compare({ activation: null }).status, 'missing_identity');
  writeFileSync(join(dir, 'other'), 'modified');
  assert.equal(compare().status, 'artifact_unverified');
});

test('unbound change reports cannot impersonate active releases', () => {
  assert.throws(() => replay('demo-changes.json', {
    schema_version: 'skills-refiner.collection.changes.v1', operation_id: 'unknown',
  }), /invalid_change_review/u);
});

test('read-only CLI is exclusive and the no-script page escapes hostile historical values', () => {
  for (const args of [['--share'], ['--copy-cwd'], ['--agents', 'all'], ['--evidence-dir'], ['--html', '--json']]) {
    assert.throws(() => parseArgv(['--history-local', ...args]));
  }
  const input = fixture();
  const e = probe('codex', 7);
  e.probe.cwd = '</script><img src=x>';
  input.evidence.push(e);
  const page = renderHistoryHtml(buildHistory(input));
  assert.match(page, /&lt;img src=x&gt;/u);
  assert.doesNotMatch(page, /<img|unsafe-inline/u);
  assert.match(page, /目录路径一致/u);
  assert.match(page, /无后测/u);
});

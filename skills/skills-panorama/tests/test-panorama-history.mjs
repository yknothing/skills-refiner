import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runtimeDeploymentDigest } from '../../skill-hygiene/lib/runtime-profile.mjs';
import { sha256 } from '../../skill-hygiene/lib/runtime-evidence.mjs';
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

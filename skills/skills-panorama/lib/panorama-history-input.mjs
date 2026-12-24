// Only controller metadata and explicitly selected, checksummed observation files.
// Saved paths inside reports are data, never additional input locations.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { memberLookup } from './panorama-adoption.mjs';
import { readBounded } from './panorama-governance.mjs';
import { parseReport } from './panorama-compare.mjs';
import { readRuntimeProfileReceipt } from '../../skill-hygiene/lib/runtime-profile.mjs';
import { COLLECTION_IDS, validateRuntimeEvidence, sha256 } from '../../skill-hygiene/lib/runtime-evidence.mjs';
import { validateManagedPlan, validateManagedOperation } from '../../skill-hygiene/lib/managed-collection-contract.mjs';
import { validateCollectionPlan, validateOperationRecord } from '../../skill-hygiene/lib/collection-contract.mjs';

function check(ok, code) {
  if (!ok) throw new Error(code);
}

function list(dir, optional = false) {
  try {
    check(lstatSync(dir).isDirectory() && realpathSync(dir) === dir, 'unsafe_history_directory');
    const names = readdirSync(dir).sort();
    check(names.length <= 4096, 'history_directory_limit');
    return names;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  }
}

function readRelease(home, dir, collection, id, read, receipts, plans) {
  const plan = parseReport(read(join(dir, 'plan.json')));
  const operation = parseReport(read(join(dir, 'operation.json')));
  if (collection === 'prodcraft') {
    validateCollectionPlan(plan);
    validateOperationRecord(operation);
  } else {
    validateManagedPlan(plan);
    validateManagedOperation(operation);
  }
  check(plan.home === home && plan.collection_id === collection && operation.collection_id === collection
    && operation.operation_id === id && operation.plan_hash === plan.plan_hash
    && id === `${collection}-${plan.plan_hash.slice(7, 19)}`, 'collection_operation_mismatch');
  plans.set(id, plan);
  if (plan.predecessor?.active_record?.activated_at) receipts.push(plan.predecessor.active_record);
  return {
    activatedAt: null, collection, operation: id, planHash: plan.plan_hash, revision: plan.source.revision,
    artifact: plan.source.tree_digest, members: plan.source.members.map((m) => m.name),
    state: operation.state, createdAt: plan.created_at,
    committedAt: operation.state === 'COMMITTED' ? operation.updated_at : null,
  };
}

function readBody(name, data, source) {
  const host = name.split('-')[0];
  const isolated = name.endsWith('-isolated-body.json');
  const method = isolated ? 'isolated_invocation' : 'body_read';
  const samples = host === 'pi' ? data : [data];
  check(Array.isArray(samples) && samples.length > 0 && samples.length <= 4096, 'invalid_body_samples');
  return samples.map((sample) => {
    const digest = host === 'pi' ? sample.body_sha256 : sample.sha256;
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest), 'invalid_body_digest');
    if (host === 'pi') check(typeof sample.name === 'string' && /^[\w.:-]{1,256}$/u.test(sample.name), 'invalid_body_name');
    if (isolated) {
      check(sample.method === 'native explicit invocation with local rejecting endpoint'
        && Array.isArray(sample.responses) && Number.isInteger(sample.exit), 'invalid_isolated_capture');
    } else check(typeof sample.full === 'boolean', 'invalid_body_capture');
    // One invocation can retry the same request. It is never several independent uses.
    const loaded = isolated ? sample.responses.some((r) => r?.body === true && r.marker === true)
      : sample.full;
    return {
      host, source, method, digest, name: host === 'pi' ? sample.name : null,
      body: loaded ? 'observed' : 'unverified', usage: 'unverified',
      exit: isolated ? sample.exit : null,
    };
  });
}

function nativeDetails(data, host) {
  if (data.schema_version !== 'skills-refiner.native-catalog.v1') return null;
  const { execution, decoding } = data.probe_result ?? {};
  const passed = data.outcome === 'pass';
  const source = { claude: 'native_init', codex: 'native_prompt', cursor: 'native_skills_menu' }[host];
  check(source && data.source === source && data.host === host && data.binding === 'unbound'
    && data.body_access === 'unverified' && data.usage === 'unverified'
    && ['pass', 'blocked', 'unsupported'].includes(data.outcome)
    && typeof data.build === 'string' && data.build.length <= 300
    && typeof data.cwd === 'string' && data.cwd.length <= 4096
    && typeof data.at === 'string' && new Date(data.at).toISOString() === data.at
    && execution && decoding && passed === (execution.outcome === 'exit_zero' && decoding.outcome === 'parsed')
    && (!passed || (execution.exit_code === 0 && decoding.error_code == null))
    && data.rows.length <= 4096 && data.rows.every((row) => row.name && row.enabled !== false)
    && (!passed || host !== 'codex' || data.rows.length > 0)
    && (passed || data.rows.length === 0), 'invalid_native_catalog');
  const menu = data.menu;
  if (host === 'cursor') check(Number.isInteger(menu?.rows) && Array.isArray(menu.rejected)
    && menu.rows >= data.rows.length + menu.rejected.length && menu.rows <= 4096
    && (passed ? menu.rows > 0 : menu.rows === 0), 'invalid_native_menu');
  return {
    build: data.build, cwd: data.cwd, outcome: data.outcome,
    exit: execution.exit_code, failure: execution.failure_class, error: decoding.error_code,
    rows: host === 'cursor' ? menu.rows : data.rows.length,
    rejected: host === 'cursor' ? menu.rejected.length : 0,
    body: 'unverified', usage: 'unverified',
  };
}

// Explicit metadata extracts only. Never follow a path into a session log.
function skillCalls(events, source) {
  check(Array.isArray(events) && events.length <= 4096, 'invalid_skill_events');
  const calls = new Map();
  const identifier = (v) => typeof v === 'string' && /^[\w.-]{1,256}$/u.test(v);
  for (const e of events) {
    const block = e?.message?.content?.[0];
    const start = e?.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Skill';
    const end = e?.type === 'user' && block?.type === 'tool_result';
    const id = start ? block.id : block?.tool_use_id;
    check((start || end) && e.message.content.length === 1 && e.isSidechain !== true
      && identifier(id) && identifier(e.sessionId)
      && typeof e.cwd === 'string' && e.cwd.startsWith('/') && e.cwd.length <= 4096
      && typeof e.timestamp === 'string' && new Date(e.timestamp).toISOString() === e.timestamp,
    'invalid_skill_event');
    const key = sha256(JSON.stringify([e.sessionId, e.cwd, id]));
    if (start) {
      const name = block.input?.skill;
      check(!calls.has(key) && typeof name === 'string' && /^[\w.:-]{1,256}$/u.test(name), 'invalid_skill_call');
      calls.set(key, { host: 'claude', name, cwd: e.cwd, at: e.timestamp, source,
        id: key, usage: 'requested', completed: null });
    } else {
      const call = calls.get(key);
      check(call && !call.completed && e.timestamp >= call.at && typeof block.is_error === 'boolean',
        'unmatched_skill_result');
      call.completed = e.timestamp;
      call.usage = block.is_error ? 'failed' : 'invoked';
    }
  }
  return [...calls.values()];
}

function workspaceUsage(data, source, invocations, bodies, coverage) {
  const { cwd, events } = data;
  const hosts = ['opencode', 'cursor', 'codex', 'claude', 'droid'];
  check(data.schema === 'skills-refiner.workspace-usage.v1' && typeof cwd === 'string'
    && cwd.startsWith('/') && cwd.length <= 4096 && Array.isArray(events) && events.length <= 16384
    && data.coverage && typeof data.coverage === 'object', 'invalid_usage_scope');
  const seen = new Set();
  for (const row of events) {
    const { host, name, id, kind, at, digest, completed = null } = row;
    const call = host === 'claude' || host === 'opencode' || host === 'droid';
    check(hosts.includes(host) && ['observed', 'partial'].includes(data.coverage[host])
      && typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id) && !seen.has(id)
      && typeof name === 'string' && /^[\w.:-]{1,128}$/u.test(name)
      && (at === null || (typeof at === 'string' && Number.isFinite(Date.parse(at))))
      && (call && kind !== 'requested'
        ? typeof at === 'string' && typeof completed === 'string' && Date.parse(completed) >= Date.parse(at)
        : completed === null)
      && ((call ? ['requested', 'invoked', 'failed'] : ['read', 'partial_read']).includes(kind)
        || (host === 'codex' && kind === 'matched_read'))
      && (digest === null ? call && (host === 'claude' || kind !== 'invoked')
        : typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest)), 'invalid_usage_event');
    const proof = row.activation;
    const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
    check(proof === undefined || (host === 'droid' && kind === 'invoked'
      && validHash(proof?.path_sha256) && validHash(proof?.body_sha256)
      && new Date(at).toISOString() === at && new Date(completed).toISOString() === completed),
    'invalid_activation');
    seen.add(id);
    if (call) {
      const activation = proof && { path_sha256: proof.path_sha256, body_sha256: proof.body_sha256 };
      invocations.push({ host, name, cwd, at, completed, source, id: `sha256:${id}`, usage: kind, digest, activation });
    } else {
      bodies.push({ host, name, cwd, at, source, id, digest, method: kind, body: 'observed', usage: 'unverified' });
    }
  }
  for (const [host, status] of Object.entries(data.coverage)) {
    const rows = events.filter((r) => r.host === host);
    const labels = { observed: '有记录', partial: '覆盖不完整', unavailable: '数据不可用', no_evidence: '未见可核对事件' };
    check(hosts.includes(host) && Object.hasOwn(labels, status) && (status === 'partial'
      || (status === 'observed') === Boolean(rows.length)), 'invalid_usage_coverage');
    coverage.push({ host, source, cwd, status, events: rows.length,
      note: `${labels[status]} · ${rows.length} 条 · ${cwd}` });
  }
}

function readArchive(dir, read, addProbe, archives, coverage, releases, bodies, invocations, changes) {
  list(dir);
  const sums = new TextDecoder('utf-8', { fatal: true }).decode(read(join(dir, 'SHA256SUMS')));
  const selected = new Set();
  for (const line of sums.split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})  ((?:(?:runtime|host)-(?:claude|codex|cursor)|[a-z0-9-]+-catalog|(?:pi|kilo|(?:claude|codex)-isolated)-body|claude-skill-events|workspace-usage|[a-z0-9-]+-changes|hosts)\.json)$/u.exec(line);
    if (!match) continue;
    const [, hash, name] = match;
    check(!selected.has(name), 'duplicate_archive_record');
    selected.add(name);
    const bytes = read(join(dir, name));
    check(sha256(bytes) === `sha256:${hash}`, 'archive_hash_mismatch');
    const data = parseReport(bytes);
    if (name.endsWith('-changes.json')) {
      const release = releases.get(data.operation_id);
      const digest = (v) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/u.test(v);
      check(data.schema_version === 'skills-refiner.collection.changes.v1' && release?.state === 'COMMITTED'
        && data.registered_revision === release.revision && data.collection_id === release.collection
        && /^[a-f0-9]{40}$/u.test(data.head) && digest(data.package_digest) && digest(data.installed_digest)
        && data.source_matches_install === (data.package_digest === data.installed_digest)
        && ['aligned', 'reconcile_base', 'preserve_installed', 'review_draft', 'local_candidate',
          'review_drift', 'review_upgrade', 'review_routes', 'review_registry'].includes(data.next)
        && (data.source_edit_count === undefined || (Number.isSafeInteger(data.source_edit_count)
          && data.source_edit_count >= 0 && data.source_edit_count <= 512))
        && typeof data.package_dirty === 'boolean' && typeof data.remote_tracked === 'boolean'
        && ['FILESYSTEM_READY', 'DRIFTED'].includes(data.controller_status) && data.mutation_occurred === false
        && Array.isArray(data.rows) && data.rows.every((r) => typeof r.path === 'string' &&
          ['conflict', 'installed_only', 'source_only', 'worktree_only', 'captured'].includes(r.kind)),
      'invalid_change_review');
      changes.push({ source: hash, collection: release.collection, revision: release.revision,
        head: data.head, tracked: data.remote_tracked, dirty: data.package_dirty, state: data.controller_status,
        sourceEditCount: data.source_edit_count, next: data.next, installed: data.installed_digest, draft: data.package_digest,
        rows: data.rows.map(({ path, kind }) => ({ path, kind })) });
    } else if (name === 'workspace-usage.json') {
      workspaceUsage(data, hash, invocations, bodies, coverage);
    } else if (name === 'claude-skill-events.json') {
      invocations.push(...skillCalls(data, hash));
    } else if (name.endsWith('-body.json')) {
      bodies.push(...readBody(name, data, hash));
    } else if (name === 'hosts.json') {
      const rows = Array.isArray(data) ? data : data.hosts;
      check(Array.isArray(rows), 'invalid_host_inventory');
      for (const r of rows) {
        check(typeof r.host === 'string', 'invalid_host_inventory');
        coverage.push({ host: r.host, note: typeof r.level === 'string' ? r.level : null, source: hash });
      }
    } else if (name.endsWith('-catalog.json')) {
      const host = name.slice(0, -'-catalog.json'.length);
      const rows = Array.isArray(data) ? data : data.rows;
      check((!data.host || data.host === host) && Array.isArray(rows)
        && rows.every((r) => typeof r?.name === 'string' && r.name.length <= 512), 'invalid_catalog');
      const native = nativeDetails(data, host);
      const enabled = rows.filter((r) => r.enabled !== false);
      const seen = new Set(enabled.map((r) => r.name));
      const at = !Array.isArray(data) && typeof data.at === 'string'
        && /(?:Z|[+-]\d\d:\d\d)$/u.test(data.at) ? new Date(data.at).toISOString() : null;
      // These captures lack deployment digests. Even a path hit is not a revision binding.
      const candidates = new Map();
      for (const release of releases.values()) {
        if (!at || !release.committedAt || release.committedAt > at) continue;
        const old = candidates.get(release.collection);
        if (!old || old.committedAt < release.committedAt) candidates.set(release.collection, release);
      }
      archives.push({
        host, at, source: hash, scope: host.endsWith('-mirror') ? 'mirror'
          : host.endsWith('-isolated') ? 'isolated' : 'unbound',
        ...(native ? { native, archive: basename(dir), names: [...seen].sort() } : {}),
        count: native && native.outcome !== 'pass' ? null : seen.size, disabled: rows.length - enabled.length,
        candidates: [...candidates.values()].map((r) => ({
          collection: r.collection, operation: r.operation, revision: r.revision,
          sameNames: r.members.filter((n) => seen.has(n)),
        })).filter((r) => r.sameNames.length),
      });
    } else addProbe(data, name.split('-')[1].split('.')[0]);
  }
  check(selected.size, 'no_supported_archive_records');
}

export function readHistoryInputs(home, directories = []) {
  check(home && resolve(home) === realpathSync(home) && directories.length <= 16, 'invalid_history_scope');
  const base = join(home, 'Library', 'Application Support', 'skills-refiner');
  let remaining = 128 * 1024 * 1024;
  const read = (path) => {
    const bytes = readBounded(path, Math.min(remaining, 8 * 1024 * 1024));
    remaining -= bytes.length;
    return bytes;
  };
  const profileRoot = join(base, 'runtime-profile', 'operations');
  const profiles = [];
  for (const id of list(profileRoot, true)) {
    if (!/^runtime-profile-[0-9a-f]{12}$/u.test(id)) continue;
    const dir = join(profileRoot, id);
    list(dir);
    const journal = join(dir, 'journal');
    const entries = list(journal);
    for (const path of [join(dir, 'plan.json'), join(dir, 'operation.json'),
      ...entries.map((name) => join(journal, name)), join(dir, 'active.after.json')]) {
      let stat;
      try { stat = lstatSync(path); } catch (e) {
        if (e.code === 'ENOENT' && path.endsWith('/active.after.json')) continue;
        throw e;
      }
      check(stat.isFile() && stat.size <= 8 * 1024 * 1024 && (remaining -= stat.size) >= 0, 'unsafe_history_file');
    }
    const receipt = readRuntimeProfileReceipt(home, id);
    check(profiles.length < 256, 'profile_count_limit');
    profiles.push(receipt);
  }
  const plans = new Map();
  const releases = new Map();
  const receipts = [];
  for (const collection of COLLECTION_IDS) {
    const root = join(home, '.agents', 'skill-control', 'collections', collection, 'operations');
    for (const id of list(root, true)) {
      if (!id.startsWith(collection + '-') || !/^[a-f0-9]{12}$/u.test(id.slice(collection.length + 1))) continue;
      const dir = join(root, id);
      list(dir);
      releases.set(id, readRelease(home, dir, collection, id, read, receipts, plans));
    }
    const parent = join(root, '..');
    if (list(parent, true).includes('active.json')) {
      const active = parseReport(read(join(parent, 'active.json')));
      check(active.collection_id === collection, 'collection_active_mismatch');
      receipts.push(active);
    }
  }
  for (const receipt of receipts) {
    const r = releases.get(receipt.operation_id);
    if (!r) continue;
    check(receipt.schema_version === 'skills-refiner.collection.active.v2'
      && r.planHash === receipt.plan_hash && r.collection === receipt.collection_id
      && (!r.activatedAt || r.activatedAt === receipt.activated_at)
      && new Date(receipt.activated_at).toISOString() === receipt.activated_at
      && r.createdAt <= receipt.activated_at && (!r.committedAt || receipt.activated_at <= r.committedAt),
    'collection_active_mismatch');
    r.activatedAt = receipt.activated_at;
  }
  const byId = new Map();
  function addProbe(doc, host, digest = doc.evidence_id) {
    validateRuntimeEvidence(doc);
    check(doc.probe.adapter_id === host && doc.evidence_id === digest, 'probe_identity_mismatch');
    byId.set(doc.evidence_id, doc);
  }
  for (const agent of ['claude', 'codex', 'cursor']) {
    const dir = join(base, 'runtime-evidence', agent);
    for (const name of list(dir, true)) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      addProbe(parseReport(read(join(dir, name))), agent, 'sha256:' + name.slice(0, 64));
    }
  }
  const archives = [];
  const coverage = [];
  const bodies = [];
  const invocations = [];
  const changes = [];
  for (const dir of new Set(directories)) readArchive(dir, read, addProbe, archives, coverage, releases, bodies, invocations, changes);
  return { lookup: memberLookup(home, plans, read), profiles, releases, evidence: [...byId.values()], archives, coverage, bodies, invocations, changes };
}

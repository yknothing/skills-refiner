// Only controller metadata and explicitly selected, checksummed observation files.
// Saved paths inside reports are data, never additional input locations.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

function readRelease(home, dir, collection, id, read, receipts) {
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
  if (plan.predecessor?.active_record?.activated_at) receipts.push(plan.predecessor.active_record);
  return {
    activatedAt: null, collection, operation: id, planHash: plan.plan_hash, revision: plan.source.revision,
    artifact: plan.source.tree_digest, members: plan.source.members.map((m) => m.name),
    state: operation.state, createdAt: plan.created_at,
    committedAt: operation.state === 'COMMITTED' ? operation.updated_at : null,
  };
}

function readArchive(dir, read, addProbe, archives, coverage, releases) {
  list(dir);
  const sums = new TextDecoder('utf-8', { fatal: true }).decode(read(join(dir, 'SHA256SUMS')));
  const selected = new Set();
  for (const line of sums.split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})  ((?:(?:runtime|host)-(?:claude|codex|cursor)|[a-z0-9-]+-catalog|hosts)\.json)$/u.exec(line);
    if (!match) continue;
    const [, hash, name] = match;
    check(!selected.has(name), 'duplicate_archive_record');
    selected.add(name);
    const bytes = read(join(dir, name));
    check(sha256(bytes) === `sha256:${hash}`, 'archive_hash_mismatch');
    const data = parseReport(bytes);
    if (name === 'hosts.json') {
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
        count: seen.size, disabled: rows.length - enabled.length,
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
  const releases = new Map();
  const receipts = [];
  for (const collection of COLLECTION_IDS) {
    const root = join(home, '.agents', 'skill-control', 'collections', collection, 'operations');
    for (const id of list(root, true)) {
      if (!id.startsWith(collection + '-') || !/^[a-f0-9]{12}$/u.test(id.slice(collection.length + 1))) continue;
      const dir = join(root, id);
      list(dir);
      releases.set(id, readRelease(home, dir, collection, id, read, receipts));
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
  for (const dir of new Set(directories)) readArchive(dir, read, addProbe, archives, coverage, releases);
  return { profiles, releases, evidence: [...byId.values()], archives, coverage };
}

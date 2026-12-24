// Route plans are explicit successors. Move endpoints are derived, never read from a journal.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalJson } from './cleanup-contract.mjs';
import { inspectCollectionEntry, moveCollectionEntryExclusive } from './cleanup-macos.mjs';
import { DIRECT_MEMBERS } from './managed-collection-contract.mjs';
import { fileInventory, ManagedCollectionError, upgradeRoutes } from './managed-collection.mjs';
import { copyVerified, inputs } from './route-rehearsal.mjs';

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const identity = (home, path) => inspectCollectionEntry({ home, path }).manifest_hash;
function guard(ok, message) {
  if (!ok) throw new ManagedCollectionError('route_conflict', message, 'recovery_required');
}

function capture(active, source) {
  const { blockers } = upgradeRoutes(active, source.members);
  const names = DIRECT_MEMBERS.filter((n) => blockers.some((r) => r.name === n));
  const entries = inputs(active.home, names);
  guard(names.length && blockers.every((b) => entries.some((e) => join(active.home, e.key) === b.path)),
    'conflict outside the rehearsed routes');
  return entries;
}

function bound(entries) {
  return entries.map(({ name, key, link, original }) => ({ name, key, link, manifest: original?.manifest_hash ?? null }));
}

export function bindRoutes(active, source, manifest, readPrivateJson) {
  guard(active?.collection_id === 'better-skills', 'expected an existing Better Skills generation');
  const path = resolve(manifest);
  const dir = dirname(path);
  guard(realpathSync(dir) === dir && basename(path) === 'manifest.json', 'invalid route archive');
  const { value, digest } = readPrivateJson(dir, path, 'invalid_route_manifest');
  const entries = capture(active, source);
  guard(value.schema_version === 'skills-refiner.route-rehearsal.v1' && value.status === 'RESTORED'
    && value.scope === 'isolated_home' && value.live_mutation === false && value.phases?.switched === 0
    && value.report?.head === source.revision && value.report.operation_id === active.collection_id + '-' + active.plan_hash.slice(7, 19)
    && value.report.registered_revision === active.source.revision && same(entries, value.entries),
  'stale rehearsal or different candidate');
  for (const entry of entries.filter((e) => e.original?.entry_kind === 'directory')) {
    const archived = join(dir, 'originals', entry.name);
    guard(same([...fileInventory(archived)], [...fileInventory(join(active.home, entry.key))])
      && inspectCollectionEntry({ home: dir, path: archived, runtimeHome: active.home }).security_metadata_hash
        === entry.original.security_metadata_hash, 'archive differs from original');
  }
  return { archive_digest: digest, entries: bound(entries) };
}

export function verifyRoutes(active, plan) {
  guard(same(bound(capture(active, plan.source)), plan.route_switch.entries), 'routes changed after planning');
}

export function outsideRoutes(plan, rows) {
  if (!plan.route_switch) return rows;
  const paths = new Set(plan.route_switch.entries.map((e) => join(plan.home, e.key)));
  return rows.filter((r) => !paths.has(r.path));
}

export function routeStage(paths) {
  return join(paths.quarantineOperationRoot, 'successor', 'collection');
}

function steps(plan, paths) {
  const old = [], flat = [], fresh = [];
  for (const entry of plan.route_switch.entries) {
    const path = join(plan.home, entry.key);
    const target = join(plan.target.collection_root, entry.name);
    if (entry.link && resolve(dirname(path), entry.link) === target) continue;
    if (entry.manifest) {
      (entry.link ? old : flat).push({ from: path, to: join(paths.quarantineOperationRoot, 'routes', entry.key),
        original: entry.manifest });
    }
    if (entry.link || !entry.manifest) fresh.push({
      from: join(paths.quarantineOperationRoot, 'successor', entry.key), to: path, target,
    });
  }
  return [...old, ...flat, {
    from: plan.target.collection_root, to: join(paths.quarantineOperationRoot, 'predecessor', 'collection'),
    original: plan.predecessor.collection.native_manifest,
  }, { from: routeStage(paths), to: plan.target.collection_root }, ...fresh];
}

export function prepareRoutes(plan, paths) {
  for (const entry of plan.route_switch.entries) {
    if (entry.manifest && !entry.link) copyVerified(plan.home, entry.key, paths.recoveryPreState, join('routes', entry.name));
  }
  const ids = steps(plan, paths).map(({ from, original, target }) => {
    if (target) {
      mkdirSync(dirname(from), { recursive: true, mode: 0o700 });
      symlinkSync(target, from);
    }
    const id = identity(plan.home, from);
    guard(!original || id === original, 'predecessor identity changed');
    return id;
  });
  return { ids, cursor: 0, direction: 'apply', activated_at: new Date().toISOString() };
}

export function sealLog(plan, journal) {
  const { checksum: ignored, ...log } = journal;
  return { ...log, checksum: createHash('sha256').update(canonicalJson([plan.plan_hash, log])).digest('hex') };
}

// Simulate complete prefixes, including overlaps (old and new collection use the same path).
// A crash between rename and CAS can leave exactly one unrecorded move.
export function routePosition(plan, paths, log) {
  const moves = steps(plan, paths);
  guard(log && moves.length === log.ids.length, 'invalid move count');
  const state = new Map();
  for (const [i, { from, to, original }] of moves.entries()) {
    guard(!original || log.ids[i] === original, 'original identity mismatch');
    state.set(from, log.ids[i]);
    if (!state.has(to)) state.set(to, null);
  }
  const observed = new Map();
  for (const path of state.keys()) {
    observed.set(path, lstatSync(path, { throwIfNoEntry: false }) ? identity(plan.home, path) : null);
  }
  for (const entry of plan.route_switch.entries) {
    const path = join(plan.home, entry.key);
    if (!state.has(path)) guard(identity(plan.home, path) === entry.manifest, 'retained route drift');
  }
  for (const exposure of plan.predecessor.exposures) {
    guard(identity(plan.home, exposure.path) === exposure.native_manifest, 'collection exposure changed');
  }
  const next = log.cursor + (log.direction === 'apply' ? 1 : -1);
  for (let i = 0; i <= moves.length; i++) {
    if ((i === log.cursor || i === next) && [...state].every(([p, id]) => observed.get(p) === id)) return i;
    if (i < moves.length) {
      state.set(moves[i].from, null);
      state.set(moves[i].to, log.ids[i]);
    }
  }
  guard(false, 'occupied destination, missing backup or edited route');
}

export function moveRoutes(plan, paths, log, save, interrupt) {
  const moves = steps(plan, paths);
  const forward = log.direction === 'apply';
  while (log.cursor !== (forward ? moves.length : 0)) {
    const i = forward ? log.cursor : log.cursor - 1;
    const { from, to } = moves[i];
    moveCollectionEntryExclusive({ home: plan.home, source: forward ? from : to,
      destination: forward ? to : from, expectedManifest: log.ids[i] });
    interrupt(log.direction + '_move_' + (i + 1));
    log.cursor += forward ? 1 : -1;
    save(log);
  }
  guard(routePosition(plan, paths, log) === log.cursor, 'move postcondition failed');
}

export function routeIssues(plan, paths) {
  const issues = [];
  for (const { key, link, manifest, name } of plan.route_switch.entries) {
    const path = join(plan.home, key);
    const target = join(plan.target.collection_root, name);
    const retained = link && resolve(dirname(path), link) === target;
    try {
      if (!link && manifest) {
        if (lstatSync(path, { throwIfNoEntry: false })) throw new Error();
        const backup = join(paths.recoveryPreState, 'routes', name);
        const saved = join(paths.quarantineOperationRoot, 'routes', key);
        if (inspectCollectionEntry({ home: plan.home, path: backup }).security_metadata_hash
              !== inspectCollectionEntry({ home: plan.home, path: saved }).security_metadata_hash
            || !same([...fileInventory(backup)], [...fileInventory(saved)])) throw new Error();
      } else if (realpathSync(path) !== target || readlinkSync(path) !== (retained ? link : target)) throw new Error();
      if (manifest && identity(plan.home, retained ? path : join(paths.quarantineOperationRoot, 'routes', key)) !== manifest) throw new Error();
    } catch { issues.push('ROUTE_DRIFT:' + key); }
  }
  return issues;
}

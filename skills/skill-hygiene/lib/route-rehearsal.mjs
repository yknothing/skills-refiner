// A rehearsal owns only its fresh private mirror. No option selects a live mutation target.
import { spawnSync } from 'node:child_process';
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalJson } from './cleanup-contract.mjs';
import { inspectCollectionEntry, moveCollectionEntryExclusive } from './cleanup-macos.mjs';
import {
  DIRECT_MEMBERS, DIRECT_ROOTS, fileInventory, ManagedCollectionError, reviewManagedChanges, upgradeRoutes,
} from './managed-collection.mjs';

const flat = '.agents/skills';
const collection = join(flat, 'better-skills');
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const identity = (home, path, runtimeHome = home) => inspectCollectionEntry({ home, path, runtimeHome });
function requireMatch(ok, reason) {
  if (!ok) throw new ManagedCollectionError('route_rehearsal_blocked', reason);
}

export function inputs(home, names) {
  const entries = [];
  for (const name of names) {
    for (const root of [flat, ...DIRECT_ROOTS]) {
      const key = join(root, name);
      const path = join(home, key);
      requireMatch(realpathSync(dirname(path)) === dirname(path), 'indirect route root');
      const info = stat(path);
      if (root === flat) {
        requireMatch(info?.isDirectory(), 'expected independent directory');
      } else if (info) {
        requireMatch(info.isSymbolicLink(), 'preserve independent agent override for separate review');
        const target = realpathSync(path);
        const raw = readlinkSync(path);
        requireMatch([target, relative(dirname(path), target)].includes(raw)
          && [join(home, flat, name), join(home, collection, name)].includes(target),
          'unknown agent target');
      }
      entries.push({ key, name, link: info?.isSymbolicLink() ? readlinkSync(path) : null,
        original: info ? identity(home, path) : null });
    }
  }
  return entries;
}

export function copyVerified(home, key, destination, targetKey = key, runtimeHome = home) {
  const path = join(home, key);
  const target = join(destination, targetKey);
  const before = identity(home, path, runtimeHome);
  const files = [...fileInventory(path)];
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const copied = spawnSync('/usr/bin/ditto', ['--rsrc', '--extattr', '--acl', path, target],
    { env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
  requireMatch(copied.status === 0 && canonicalJson([...fileInventory(target)]) === canonicalJson(files)
    && identity(destination, target, runtimeHome).security_metadata_hash === before.security_metadata_hash
    && canonicalJson(identity(home, path, runtimeHome)) === canonicalJson(before), 'copy verification failed');
  return new Map(files);
}

// Each entry is renamed, never rewritten. Reverse moves check the original device, inode and manifest.
function exercise(home, moves, observe) {
  const journal = [];
  function move(from, to, id) {
    moveCollectionEntryExclusive({ home, source: from, destination: to,
      expectedManifest: id.manifest_hash, expectedDevice: id.device, expectedInode: id.inode });
  }
  const steps = moves.map(([from, to]) => [from, to, identity(home, from)]);
  observe('before', home, 0);
  try {
    for (const [from, to, id] of steps) {
      move(from, to, id);
      journal.push([to, from, id]);
      observe('move', home, journal.length);
    }
    observe('switched', home, journal.length);
  } finally {
    // Check the entire reverse path before undoing even one move.
    const vacated = new Set();
    for (const [from, to, id] of journal.reverse()) {
      requireMatch(canonicalJson(identity(home, from)) === canonicalJson(id)
        && (vacated.has(to) || !stat(to)), 'rollback conflict');
      vacated.add(from);
    }
    for (const [from, to, id] of journal) move(from, to, id);
    for (const [from, , id] of steps) {
      requireMatch(canonicalJson(identity(home, from)) === canonicalJson(id), 'incomplete restoration');
    }
    observe('restored', home, journal.length);
  }
}

function mirror({ plan, members, names, entries, candidate, archive, observe }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'skills-refiner-routes-')));
  try {
    const active = join(home, collection);
    const stage = join(home, 'stage');
    const saved = join(home, 'saved');
    mkdirSync(saved, { mode: 0o700 });
    mkdirSync(stage, { mode: 0o700 });
    copyVerified(plan.home, collection, home);
    const next = join(stage, 'collection');
    cpSync(candidate, next, { recursive: true });
    const expected = canonicalJson([...fileInventory(candidate)]);
    for (const { root } of plan.agent_roots) {
      const path = join(root, 'better-skills');
      if (!stat(path)) continue;
      const target = join(home, relative(plan.home, path));
      requireMatch(target.startsWith(home + sep) && realpathSync(path) === plan.target.collection_root,
        'unexpected collection exposure');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      symlinkSync(active, target);
    }
    const remove = [], publish = [];
    for (const [i, { key, name, link, original }] of entries.entries()) {
      const path = join(home, key);
      const target = join(active, name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (link !== null) {
        const src = join(plan.home, key);
        const translated = join(home, relative(plan.home, realpathSync(src)));
        requireMatch(translated.startsWith(home + sep), 'route escaped mirror');
        symlinkSync(isAbsolute(link) ? translated : link, path);
        requireMatch(realpathSync(path) === translated, 'link translation mismatch');
        if (translated === target) continue;
      } else if (original) {
        copyVerified(archive, join('originals', name), home, key, home);
      }
      if (original) {
        const step = [path, join(saved, String(i))];
        if (link !== null) remove.unshift(step);
        else remove.push(step);
      }
      if (!original || link !== null) {
        const fresh = join(stage, String(i));
        symlinkSync(target, fresh);
        publish.push([fresh, path]);
      }
    }
    const probe = () => upgradeRoutes({ ...plan, home, target: { collection_root: active } }, members);
    const before = inputs(home, names);
    const blockers = probe().blockers;
    const steps = [...remove, [active, join(saved, 'collection')], [next, active], ...publish];
    exercise(home, steps, (phase, dir, n) => {
      if (phase === 'switched') {
        requireMatch(!probe().blockers.length && canonicalJson([...fileInventory(active)]) === expected,
          'switched routes disagree with package');
      }
      if (phase === 'restored') {
        requireMatch(canonicalJson(inputs(home, names)) === canonicalJson(before)
          && canonicalJson(probe().blockers) === canonicalJson(blockers), 'route restoration mismatch');
      }
      observe(phase, dir, n);
    });
    return { moves: steps.length, before: blockers.length, switched: 0, restored: blockers.length };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export function rehearseRoutes({ home, sourceRoot, output }, observe = () => {}) {
  const args = { home, collectionId: 'better-skills', sourceRoot };
  try {
    requireMatch(resolve(output) === output && realpathSync(dirname(output)) === dirname(output)
      && output !== home && !output.startsWith(home + sep), 'choose a new private directory outside HOME');
    for (let p = dirname(output); p !== dirname(p); p = dirname(p)) {
      requireMatch(!stat(join(p, '.git')), 'archive must be outside version control');
    }
    const receipt = reviewManagedChanges(args, ({ report, plan, candidate, members }) => {
      const routes = report.route_preflight;
      requireMatch(['local_candidate', 'review_routes'].includes(report.next) && !report.package_dirty
        && report.controller_status === 'FILESYSTEM_READY' && routes?.blockers.length, 'expected a clean blocked successor');
      const names = DIRECT_MEMBERS.filter((name) => routes.blockers.some((r) => r.name === name));
      const entries = inputs(home, names);
      requireMatch(routes.blockers.every((r) => entries.some((e) => join(home, e.key) === r.path)),
        'additional conflicts require separate review');
      mkdirSync(output, { mode: 0o700 });
      const differences = [];
      for (const name of names) {
        const original = copyVerified(home, join(flat, name), output, join('originals', name));
        const packaged = new Map([...fileInventory(join(candidate, name))]);
        for (const file of new Set([...original.keys(), ...packaged.keys()])) {
          differences.push({ name, file, original: original.get(file) ?? null, candidate: packaged.get(file) ?? null });
        }
      }
      const phases = mirror({ plan, members, names, entries, candidate, archive: output, observe });
      requireMatch(phases.before === routes.blockers.length && canonicalJson(inputs(home, names)) === canonicalJson(entries),
        'live routes changed during rehearsal');
      return { schema_version: 'skills-refiner.route-rehearsal.v1', status: 'RESTORED', scope: 'isolated_home',
        live_mutation: false, runtime_status: 'UNVERIFIED', report, entries, differences, phases };
    });
    requireMatch(canonicalJson(reviewManagedChanges(args)) === canonicalJson(receipt.report), 'review changed');
    // Recheck the archive itself after probes. Identity hashes include inode and device,
    // so compare portable content and stable security metadata across volumes.
    const names = receipt.entries.filter((e) => e.original && e.link === null).map((e) => e.name);
    requireMatch(canonicalJson(inputs(home, names)) === canonicalJson(receipt.entries), 'originals changed');
    for (const name of names) {
      const original = join(home, flat, name);
      const archived = join(output, 'originals', name);
      requireMatch(canonicalJson([...fileInventory(original)]) === canonicalJson([...fileInventory(archived)])
        && identity(home, original).security_metadata_hash === identity(output, archived, home).security_metadata_hash,
      'archive changed during rehearsal');
    }
    writeFileSync(join(output, 'manifest.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return receipt;
  } catch (error) {
    if (error instanceof ManagedCollectionError) throw error;
    throw new ManagedCollectionError('route_rehearsal_blocked', error.message);
  }
}

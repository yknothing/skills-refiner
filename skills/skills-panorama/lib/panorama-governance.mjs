// Offline observations only. Neither a local baseline nor a manager's selection
// grants authority to install, retarget, reactivate or retire a skill.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync,
  readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const schema = 'skills-refiner.governance.v1';
const MiB = 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const agentRoots = {
  claude: '.claude/skills', codex: '.codex/skills', cursor: '.cursor/skills',
  droid: '.factory/skills', kimi: '.kimi-code/skills', gemini: '.gemini/skills',
  pi: '.pi/agent/skills', opencode: '.config/opencode/skills', copilot: '.copilot/skills',
  qwen: '.qwen/skills', cline: '.cline/skills', 'workbuddy-ai': '.workbuddy-ai/skills',
};

export function readBounded(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw new Error('file_limit');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw new Error('changed');
      offset += n;
    }
    if (before.ctimeMs !== fstatSync(fd).ctimeMs) throw new Error('changed');
    return bytes;
  } finally { closeSync(fd); }
}

// Hash the exact bundle (including scripts, dependencies and mode bits) once
// per physical directory. No repository traversal or child symlink following.
function fingerprint(root, budget) {
  const hash = createHash('sha256');
  let remaining = 128 * MiB;
  let files = 0;
  function visit(dir, depth) {
    if (depth > 32 || realpathSync(dir) !== dir) throw new Error('unsafe_tree');
    const before = lstatSync(dir);
    for (const name of readdirSync(dir).sort()) {
      if (name === '.DS_Store' || (depth === 0 && name === '.git')) continue;
      if (++files > 12000 || --budget.files < 0) throw new Error('entry_limit');
      const path = join(dir, name);
      const stat = lstatSync(path);
      hash.update(JSON.stringify([path.slice(root.length + 1), stat.mode]));
      if (stat.isDirectory()) visit(path, depth + 1);
      else if (stat.isFile()) {
        const bytes = readBounded(path, Math.min(remaining, budget.bytes, 32 * MiB));
        remaining -= bytes.length;
        budget.bytes -= bytes.length;
        hash.update(digest(bytes));
      } else throw new Error('unsupported_tree_entry');
    }
    if (before.ctimeMs !== lstatSync(dir).ctimeMs) throw new Error('changed');
  }
  visit(root, 0);
  return hash.digest('hex');
}

function readIntent(home, library) {
  if (!library) return [];
  const data = JSON.parse(readBounded(library, 8 * MiB));
  if (!Array.isArray(data.skills)) throw new Error('invalid_magpie_library');
  const entries = [];
  for (const item of data.skills) {
    if (typeof item?.name !== 'string' || !/^[\w][\w.-]*$/u.test(item.name)
        || !Array.isArray(item.agents) || !item.agents.every((id) => typeof id === 'string')) {
      throw new Error('invalid_magpie_selection');
    }
    const path = join(dirname(library), 'library/skills', item.name);
    const from = typeof item.from === 'string' && /^[\w.-]+\/[\w.-]+$/u.test(item.from) ? item.from : null;
    for (const id of [...new Set(item.agents)].sort()) {
      const root = Object.hasOwn(agentRoots, id) ? agentRoots[id] : null;
      const projected = root ? join(home, root, item.name) : null;
      let state = 'unmapped';
      if (projected) {
        try {
          const target = realpathSync(path);
          if (!lstatSync(join(target, 'SKILL.md')).isFile()) throw new Error('missing_skill');
          state = realpathSync(projected) === target ? 'same_target' : 'different_target';
        } catch { state = 'unresolved'; }
      }
      entries.push({ name: item.name, agent: id, from, path, projected, state });
    }
  }
  return entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}


function readSupplement(file) {
  if (!file) return [];
  const data = JSON.parse(readBounded(file, 4 * MiB));
  if (!Array.isArray(data) || data.length > 5000 || data.some((entry) =>
    !['plugin', 'project', 'collection', 'system'].includes(entry?.scope)
    || typeof entry.path !== 'string' || resolve(entry.path) !== entry.path || entry.path === '/'
    || /[\u0000-\u001f]/u.test(entry.path))) throw new Error('invalid_supplement');
  const seen = new Set();
  return data.map(({ scope, path, pin }) => {
    if (seen.has(path)) throw new Error('duplicate_supplement');
    seen.add(path);
    if (pin === undefined) return { scope, path };
    // Pins are local claims. Check their bytes without invoking Git in a
    // supplied directory, changing receipts or trusting the current HEAD.
    const collection = scope === 'collection';
    if ((!collection && scope !== 'project') || typeof pin?.repository_id !== 'string'
        || !/^[\w.-]+\/[\w.-]+$/u.test(pin.repository_id)
        || typeof pin.source_path !== 'string' || (!collection && !path.endsWith('/' + pin.source_path))
        || (collection && (typeof pin.index_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pin.index_sha256)))
        || pin.source_path.split('/').some((part) => !part || part === '.' || part === '..')
        || typeof pin.revision !== 'string' || !/^[a-f0-9]{40}$/u.test(pin.revision)
        || typeof pin.tree_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pin.tree_sha256)) {
      throw new Error(collection ? 'invalid_collection_pin' : 'invalid_project_pin');
    }
    const { repository_id, revision, source_path, tree_sha256 } = pin;
    return { scope, path, pin: { repository_id, revision, source_path, tree_sha256,
      ...(collection ? { index_sha256: pin.index_sha256 } : {}) } };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

function collectionMismatches(supplement, home) {
  const groups = new Map();
  for (const { path, scope, pin } of supplement) {
    if (scope !== 'collection' || !pin) continue;
    const root = dirname(path);
    if (dirname(root) !== join(home, '.agents/skills')) throw new Error('invalid_collection_path');
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push({ path, pin });
  }
  const mismatches = new Set();
  for (const [root, group] of groups) {
    try {
      if (realpathSync(root) !== root) throw new Error('redirected_root');
      const raw = readBounded(join(root, 'INDEX.json'), 4 * MiB);
      const index = JSON.parse(raw);
      const indexSha = digest(raw);
      const first = group[0].pin;
      const expected = new Set(group.map(({ path }) => path));
      if (index.collection_id !== root.split('/').at(-1)
          || !Array.isArray(index.members) || index.members.length !== group.length
          || !index.members.every(({ name }) => expected.delete(root + '/' + name))
          || group.some(({ pin }) => pin.index_sha256 !== indexSha
            || pin.repository_id !== first.repository_id || pin.revision !== first.revision)
          || new Set(group.map(({ pin }) => pin.source_path)).size !== group.length) {
        throw new Error('inconsistent_collection');
      }
    } catch {
      for (const { path } of group) mismatches.add(path);
    }
  }
  return mismatches;
}

// Preserve stale claims, including missing keys, separately from observed bytes.
// Never associate a historical receipt by name alone with an unrelated copy.
function receiptSummary(home, items, gaps) {
  const file = join(home, '.agents/.skill-lock.json');
  try {
    const raw = readBounded(file, MiB);
    const lock = JSON.parse(raw);
    if (lock.version !== 3 || !lock.skills || Array.isArray(lock.skills)
        || typeof lock.skills !== 'object') throw new Error('unsupported_receipt');
    const paths = new Map(items.map((item) => [item.path, item]));
    const records = Object.entries(lock.skills).map(([key, value]) => {
      const item = /^[\w.-]+$/u.test(key) && !['.', '..'].includes(key)
        ? paths.get(join(home, '.agents/skills', key)) : null;
      const state = !item ? 'no_direct_entry' : item.kind !== 'directory'
        ? 'projection' : item.evidence === 'receipt_bound' ? 'content_bound' : 'unverified';
      const source = typeof value?.source === 'string' && /^[\w.-]+\/[\w.-]+$/u.test(value.source) ? value.source : null;
      return { key, source, state };
    });
    return { sha256: digest(raw), records };
  } catch (error) {
    if (error.code !== 'ENOENT') gaps.push({ path: file, reason: 'unreadable_receipt' });
    return null;
  }
}

export function compareInventory(previous, current) {
  if (previous?.schema_version !== schema || !Array.isArray(previous.items)
      || !Array.isArray(previous.roots) || !Array.isArray(previous.selections)) {
    throw new Error('invalid_governance_baseline');
  }
  if (previous.items.some((item) => !item || typeof item.path !== 'string' || !item.path.startsWith('/')
      || (item.tree_sha256 !== null && !/^[a-f0-9]{64}$/u.test(item.tree_sha256)))) throw new Error('invalid_baseline_entries');
  const old = new Map(previous.items.map((x) => [x.path, x]));
  if (old.size !== previous.items.length || previous.items.some((x) => typeof x.path !== 'string'
      || !Object.hasOwn(x, 'tree_sha256'))) throw new Error('invalid_baseline_entries');
  const changes = [];
  for (const item of current.items) {
    const before = old.get(item.path);
    old.delete(item.path);
    const fields = before ? [...new Set([...Object.keys(before), ...Object.keys(item)])].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(item[k])) : ['added'];
    if (fields.length) changes.push({ path: item.path, fields, before: before ?? null, after: item });
  }
  const scopeKey = (entries) => JSON.stringify(entries?.map(({ scope, path }) => [scope, path]));
  const sameScope = scopeKey(previous.supplement) === scopeKey(current.supplement)
    && JSON.stringify(previous.roots) === JSON.stringify(current.roots)
    && previous.library === current.library && previous.receipt_check === current.receipt_check;
  const comparable = sameScope && previous.complete === true && current.complete;
  for (const item of old.values()) changes.push({
    path: item.path, fields: [comparable ? 'removed' : 'not_observed'], before: item, after: null,
  });
  const selectionChanged = JSON.stringify(previous.selections) !== JSON.stringify(current.selections);
  const receiptChanged = previous.receipt?.sha256 !== current.receipt?.sha256;
  return { comparable, selection_changed: selectionChanged, receipt_changed: receiptChanged, changes,
    status: !comparable ? 'incomplete' : changes.length || selectionChanged || receiptChanged ? 'changed' : 'unchanged' };
}

// Only join supplied observations to the current inventory. Policy inputs
// cannot extend scan scope or turn an intent into a runtime observation.
export function auditSelections(items, policy, catalog = []) {
  if (!Array.isArray(policy) || !policy.length || !Array.isArray(catalog)) throw new Error('invalid_selection_input');
  const paths = new Map(items.map((item) => [item.path, item]));
  if (paths.size !== items.length) throw new Error('ambiguous_inventory_path');
  const key = ({ agent, name }) => {
    if (![agent, name].every((s) => typeof s === 'string' && /^[\w.:-]{1,200}$/u.test(s))) {
      throw new Error('invalid_selection_key');
    }
    return JSON.stringify([agent, name]);
  };
  const validPath = (p) => typeof p === 'string' && p.startsWith('/') && resolve(p) === p && !p.includes('\0');
  const groups = new Map();
  for (const row of catalog) {
    const id = key(row);
    if (row.path !== null && !validPath(row.path)) throw new Error('invalid_catalog_path');
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row.path);
  }
  const seen = new Set();
  const results = policy.map((rule) => {
    const id = key(rule);
    const { agent, name, target, tree_sha256: sha } = rule;
    if (seen.has(id) || !validPath(target) || typeof sha !== 'string' || !/^[a-f0-9]{64}$/u.test(sha)) {
      throw new Error('invalid_selection_pin');
    }
    seen.add(id);
    const rows = groups.get(id) ?? [];
    const observed = rows.map((path) => paths.get(path));
    const targets = new Set(observed.map((x) => x?.target).filter(Boolean));
    let state;
    if (!rows.length) state = 'unobserved';
    else if (targets.size > 1) state = 'ambiguous';
    else if (observed.some((x) => x?.name !== name || !x.target || !x.tree_sha256)) state = 'unresolved';
    else if (!targets.has(target)) state = 'different_target';
    else if (observed.some((x) => x.tree_sha256 !== sha)) state = 'content_drift';
    else state = 'catalog_match';
    return { agent, name, target, tree_sha256: sha, state, observed_paths: rows };
  });
  const unpinned = [...groups].filter(([id, rows]) => !seen.has(id) && rows.length > 1)
    .map(([id, rows]) => ({ key: JSON.parse(id), observed_paths: rows }));
  return { results, unpinned, review: results.filter((x) => x.state !== 'catalog_match').length + unpinned.length };
}

export function governanceSnapshot({ doc, scan, home, selectionFile, catalogFile, library = null, baseline = null, supplementFile = null, receiptCheck = false }) {
  if (scan.metadata?.scope === 'nested-projections-only') throw new Error('partial_scan');
  const observed = new Map();
  for (const entry of doc.entries) {
    for (const variant of entry.provenance_lifecycle?.variants ?? []) {
      for (const obs of variant.observations) observed.set(obs.observed_path, obs);
    }
  }
  const physical = new Map();
  const budget = { files: 150000, bytes: 1024 * MiB };
  const items = [];
  const gaps = [];
  const supplement = readSupplement(supplementFile);
  const mismatches = collectionMismatches(supplement, home);
  const pins = new Map(supplement.filter((s) => s.pin).map((s) => [s.path, s.pin]));
  const paths = new Set(scan.entries.map((e) => e.entry_path));
  const extra = [];
  for (const { path, scope } of supplement) {
    if (paths.has(path)) continue;
    paths.add(path);
    extra.push({ entry_path: path, canonical_dir: path, name: path.split('/').at(-1), entry_kind: scope });
  }
  for (const e of [...scan.entries, ...extra]) {
    const path = e.entry_path;
    const broken = e.entry_kind === 'broken_symlink';
    const target = broken ? null : e.canonical_dir ?? path;
    const direct = observed.get(path);
    const origin = observed.get(target);
    const obs = origin?.source?.repository_id ? origin : direct;
    const item = { path, name: e.name, kind: e.entry_kind, link: e.raw_link_target ?? null, target,
      source: obs?.source?.repository_id || obs?.source?.repository_url || null,
      source_path: obs?.source?.source_path ?? null,
      evidence: obs?.evidence_state?.source ?? 'unavailable',
      revision: obs?.source?.resolved_revision ?? null,
      version: obs?.version?.value || e.declared_version || null,
      tree_sha256: null };
    // A cache coordinate identifies local packaging only. A directory
    // labelled with a version or commit does not authenticate the publisher.
    if (e.entry_kind === 'plugin' && path.startsWith(home + '/')) {
      const cache = /^\.[\w-]+\/plugins\/cache\/([\w.-]+)\/([\w.-]+)\/([\w.+-]+)\//u.exec(path.slice(home.length + 1));
      if (cache) item.cache = { marketplace: cache[1], plugin: cache[2], label: cache[3] };
    }
    try {
      if (item.link !== null && readlinkSync(path) !== item.link) throw new Error('link_changed');
      if (broken) {
        if (lstatSync(resolve(dirname(path), item.link), { throwIfNoEntry: false })) throw new Error('ambiguous_target');
      } else {
        if (realpathSync(path) !== target || !lstatSync(join(target, 'SKILL.md')).isFile()) throw new Error('entry_changed');
        if (!physical.has(target)) physical.set(target, fingerprint(target, budget));
        item.tree_sha256 = physical.get(target);
      }
    } catch (error) {
      gaps.push({ path, reason: error.code ?? error.message });
    }
    const pin = pins.get(path);
    if (pin) {
      const state = !item.tree_sha256 ? 'unobserved'
        : !mismatches.has(path) && (!pin.index_sha256 || target === path)
          && item.tree_sha256 === pin.tree_sha256 ? 'matched' : 'mismatch';
      item.local_pin = { ...pin, state };
    }
    items.push(item);
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  const selections = readIntent(home, library);
  const receipt = receiptSummary(home, items, gaps);
  const result = {
    schema_version: schema, roots: Object.keys(scan.topology).sort(), library, receipt_check: receiptCheck,
    complete: doc.collectors.status === 'COMPLETE' && !gaps.length && items.length > 0,
    items, gaps, selections, receipt, supplement, physical_trees: physical.size,
    matched_pins: items.filter((item) => item.local_pin?.state === 'matched').length,
    mismatched_pins: items.filter((item) => item.local_pin?.state === 'mismatch').length,
    cache_coordinates: items.filter((item) => item.cache).length,
    unknown_origin: items.filter((item) => item.target && !item.source && item.local_pin?.state !== 'matched').length,
    broken: items.filter((item) => item.kind === 'broken_symlink').length,
  };
  if (selectionFile) {
    result.selection_audit = auditSelections(items, JSON.parse(readBounded(selectionFile, 4 * MiB)),
      catalogFile ? JSON.parse(readBounded(catalogFile, 8 * MiB)) : []);
  }
  if (baseline) {
    const prior = JSON.parse(readBounded(baseline, 64 * MiB));
    if (!prior?.generation_id || typeof prior.generation_id !== 'string') throw new Error('invalid_baseline_id');
    result.baseline_id = prior.generation_id;
    result.comparison = compareInventory(prior.governance, result);
  }
  return result;
}

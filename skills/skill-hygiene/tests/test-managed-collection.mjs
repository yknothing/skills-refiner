import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyManagedPlan, compileManagedPlan, inspectManagedSource, MANAGED_APPLY_FAULT_PHASES,
  MANAGED_REPAIR_FAULT_PHASES,
  recoverManagedOperation, repairManagedCollection, reviewManagedChanges, statusManagedCollection, undoManagedOperation,
} from '../lib/managed-collection.mjs';
import {
  computeManagedPlanHash, MANAGED_COLLECTION_SCHEMAS, validateManagedPlan,
} from '../lib/managed-collection-contract.mjs';
import { collectionSpec } from '../lib/collection-specs.mjs';
import {
  attestManagedRevision, makeManagedHome, makeManagedRoot, makeManagedSource, managedRevision, removeManagedRoot,
} from './managed-collection-fixtures.mjs';

function planned(t, collectionId = 'better-skills') {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, collectionId);
  const fixture = makeManagedHome(root, collectionId);
  const plan = compileManagedPlan({ collectionId, home: fixture.home, sourceRoot: source, revision: managedRevision(source), now: '2026-07-20T00:00:00.000Z' });
  return { root, source, fixture, plan };
}

function commitManagedSource(source, message) {
  const staged = spawnSync('/usr/bin/git', ['-C', source, 'add', '-A'], { encoding: 'utf8' });
  assert.equal(staged.status, 0, staged.stderr);
  const committed = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', message,
  ], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
}

function applyProjectionFreeSuccessor(fixture, source) {
  const sourceSkill = join(source, 'skills/bs-insight-product/SKILL.md');
  writeFileSync(sourceSkill, `${readFileSync(sourceSkill, 'utf8')}\nProjection-free baseline generation.\n`);
  commitManagedSource(source, 'projection-free baseline generation');
  const plan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T01:00:00.000Z',
  });
  assert.equal(plan.projections.length, 0);
  applyManagedPlan(plan, plan.plan_hash);
  return plan;
}

test('review covers local-only drift, conflicting drafts, capture, publication and rollback', (t) => {
  const { source, plan, fixture: { home } } = planned(t, 'langcraft');
  const collectionId = 'langcraft';
  const active = applyManagedPlan(plan, plan.plan_hash);
  const args = { home, collectionId, sourceRoot: source };
  const review = () => reviewManagedChanges(args);
  assert.equal(review().next, 'aligned');
  const installed = join(plan.target.collection_root, 'langcraft', 'SKILL.md');
  const file = join(source, 'skills', 'langcraft-router', 'SKILL.md');
  const old = readFileSync(file, 'utf8');
  const change = old + '\nAn edit worth preserving.\n';
  writeFileSync(installed, change);
  assert.equal(review().next, 'preserve_installed');
  writeFileSync(file, old + '\nAnother edit.\n');
  assert.equal(review().rows[0].kind, 'conflict');
  writeFileSync(file, change);
  const draft = review();
  assert.equal(draft.next, 'review_draft');
  assert.equal(draft.rows[0].kind, 'captured');
  assert.equal(draft.rows[0].path, 'langcraft/SKILL.md');
  assert.doesNotMatch(JSON.stringify(draft), /worth preserving/u);
  assert.equal(readFileSync(installed, 'utf8'), change);
  const commit = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'Capture draft'], { encoding: 'utf8' });
  assert.equal(commit.status, 0, commit.stderr);
  assert.equal(review().next, 'local_candidate');
  const revision = managedRevision(source);
  assert.throws(() => compileManagedPlan({ ...args, revision }), { code: 'source_revision_not_remote_tracked' });
  attestManagedRevision(source);
  assert.equal(review().next, 'review_drift');
  assert.throws(() => compileManagedPlan({ ...args, revision }), { code: 'predecessor_drift' });
  const repair = repairManagedCollection({ home, collectionId, confirmation: active.operation_id });
  assert.equal(readFileSync(join(repair.quarantined_pre_state, 'langcraft/SKILL.md'), 'utf8'), change);
  assert.equal(review().next, 'review_upgrade');
  const successor = compileManagedPlan({ ...args, revision });
  const done = applyManagedPlan(successor, successor.plan_hash);
  assert.equal(review().next, 'aligned');
  assert.equal(readFileSync(installed, 'utf8'), change);
  undoManagedOperation({ home, operationId: done.operation_id, confirmation: done.operation_id });
  assert.equal(readFileSync(installed, 'utf8'), old);
  assert.equal(readFileSync(file, 'utf8'), change);
});

test('local review preserves both Git layers, untracked and installed edits, then prepares only a tracked successor', (t) => {
  const { root, source, fixture: { home }, plan } = planned(t, 'langcraft');
  const active = applyManagedPlan(plan, plan.plan_hash);
  const review = (...opts) => spawnSync('python3', ['-IB', fileURLToPath(new URL('../bin/skill-review.py', import.meta.url)),
    '--source', 'langcraft=' + source, ...opts], { encoding: 'utf8', env: { ...process.env, HOME: home, SKILLS_REFINER_NODE_BIN: process.execPath } });
  const skill = join(source, 'skills/langcraft-router/SKILL.md');
  const extra = join(source, 'skills/langcraft-router/notes.md');
  const live = join(plan.target.collection_root, 'langcraft/SKILL.md');
  const original = readFileSync(skill, 'utf8');
  writeFileSync(skill, original + 'staged');
  assert.equal(spawnSync('/usr/bin/git', ['-C', source, 'add', '--', skill]).status, 0);
  writeFileSync(skill, original + 'draft');
  writeFileSync(live, original + 'installed');
  writeFileSync(extra, 'untracked');
  const dir = join(root, 'private');
  const result = review('--preserve', dir);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')));
  const row = manifest.collections.find((r) => r.collection === 'langcraft');
  const file = (entry) => readFileSync(join(dir, entry.sha256), 'utf8');
  assert.equal(row.next, 'preserve_installed');
  assert.equal(file(row.source_edits.find((e) => e.status === 'MM').index), original + 'staged');
  assert.equal(file(row.source_edits.find((e) => e.status === 'MM').worktree), original + 'draft');
  assert.equal(file(row.source_edits.find((e) => e.status === '??').worktree), 'untracked');
  assert.equal(file(row.installation_edits[0].version), original + 'installed');
  assert.equal(readFileSync(live, 'utf8'), original + 'installed');
  assert.notEqual(review('--preserve', dir).status, 0);
  assert.notEqual(review('--prepare', 'langcraft').status, 0);
  writeFileSync(live, original);
  commitManagedSource(source, 'reviewed successor');
  attestManagedRevision(source);
  const successor = review('--prepare', 'langcraft');
  assert.equal(successor.status, 0, successor.stderr);
  const candidate = JSON.parse(successor.stdout);
  validateManagedPlan(candidate);
  assert.equal(candidate.predecessor.operation_id, active.operation_id);
  assert.equal(candidate.source.revision, managedRevision(source));
  assert.equal(statusManagedCollection({ home, collectionId: 'langcraft' }).operation_id, active.operation_id);
});

test('review uses deployed paths and rejects unsafe inputs and different repositories', (t) => {
  const { source, plan, fixture: { home } } = planned(t, 'better-skills');
  applyManagedPlan(plan, plan.plan_hash);
  const review = () => reviewManagedChanges({ home, sourceRoot: source, collectionId: 'better-skills' });
  assert.deepEqual(review().rows, []);
  const extra = join(source, 'skills', 'bs-prdefine', 'new.md');
  writeFileSync(extra, 'draft');
  assert.equal(review().rows[0].kind, 'source_only');
  unlinkSync(extra);
  symlinkSync('/dev/null', extra);
  assert.throws(review, /cannot compare links/u);
  unlinkSync(extra);
  assert.equal(spawnSync('/usr/bin/git', ['-C', source, 'remote', 'set-url', 'origin', 'unrelated']).status, 0);
  assert.throws(review, { code: 'source_origin_mismatch' });
});

test('declarative source inspection supports folded YAML and pinned member sets', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  for (const [collectionId, count] of [['loopos', 10], ['langcraft', 6], ['better-skills', 14]]) {
    const source = makeManagedSource(join(root, collectionId), collectionId);
    const observed = inspectManagedSource({ collectionId, sourceRoot: source, revision: managedRevision(source) });
    assert.equal(observed.members.length, count);
    assert.match(observed.reference_graph_digest, /^sha256:[0-9a-f]{64}$/u);
  }
});

test('new Better releases reject registry omissions, extra names and redirected paths without disturbing active receipts', (t) => {
  const { source, plan, fixture: { home } } = planned(t);
  const args = { collectionId: 'better-skills', sourceRoot: source };
  applyManagedPlan(plan, plan.plan_hash);
  const file = join(source, 'skills.json');
  const baseline = readFileSync(file, 'utf8');
  assert.equal(reviewManagedChanges({ ...args, home }).head_registry_matches_profile, true);
  for (const change of [
    (entries) => { delete entries['bs-goal-loop']; },
    (entries) => { entries.extra = { path: 'skills/extra/SKILL.md' }; },
    (entries) => { entries['bs-goal-loop'].path = 'skills/other/SKILL.md'; },
  ]) {
    const doc = JSON.parse(baseline);
    change(doc.skills['self-developed']);
    writeFileSync(file, JSON.stringify(doc));
    commitManagedSource(source, 'change source registry');
    const review = reviewManagedChanges({ ...args, home });
    assert.equal(review.head_registry_matches_profile, false);
    assert.equal(review.next, 'review_registry');
    assert.throws(() => inspectManagedSource({ ...args, revision: managedRevision(source) }),
      { code: 'registry_profile_mismatch' });
    assert.equal(statusManagedCollection({ home, collectionId: args.collectionId }).status, 'FILESYSTEM_READY');
  }
});

test('managed source identity is stable across restrictive umasks', (t) => {
  const originalUmask = process.umask();
  try {
    process.umask(0o022);
    const root = makeManagedRoot();
    t.after(() => removeManagedRoot(root));
    const source = makeManagedSource(root, 'better-skills');
    const revision = managedRevision(source);
    const ordinary = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
    process.umask(0o077);
    const restrictive = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
    assert.deepEqual(restrictive, ordinary);
  } finally { process.umask(originalUmask); }
});

test('source inspection rejects a current member with invalid portable YAML', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, readFileSync(skillPath, 'utf8').replace(
    'description: Use when testing managed collection member bs-prdefine.',
    'description: Use when testing managed collection member bs-prdefine. Portability: invalid.',
  ));
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'invalid portable frontmatter'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  assert.throws(() => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }), /not portable YAML/u);
});

test('source inspection fails when a canonical current member is missing', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  rmSync(join(source, 'skills/bs-prdefine'), { recursive: true });
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '-A'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  const commit = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'remove canonical member'], { encoding: 'utf8' });
  assert.equal(commit.status, 0, commit.stderr);
  attestManagedRevision(source);
  assert.throws(() => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }), /source member bs-prdefine/u);
});

test('source inspection rejects a clean local commit absent from origin tracking refs', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nUnpushed local generation.\n`);
  const committed = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-am', 'unpushed local generation',
  ], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  assert.throws(
    () => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }),
    /origin remote-tracking ref/u,
  );
  attestManagedRevision(source);
  assert.doesNotThrow(
    () => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }),
  );
});

test('ignored and empty local paths cannot enter managed source identity', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  writeFileSync(join(source, '.gitignore'), '.DS_Store\nignored-local/\n');
  const committed = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'add', '.gitignore',
  ], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  const commit = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', 'ignore local metadata',
  ], { encoding: 'utf8' });
  assert.equal(commit.status, 0, commit.stderr);
  attestManagedRevision(source);
  const expected = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) });
  writeFileSync(join(source, '.DS_Store'), 'ignored metadata\n');
  mkdirSync(join(source, 'ignored-local'));
  const observed = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) });
  assert.deepEqual(observed, expected);
});

test('visible worktree-only bytes cannot enter managed source identity', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const revision = managedRevision(source);
  const expected = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
  writeFileSync(join(source, 'untracked.txt'), 'untracked local bytes\n');
  writeFileSync(join(source, 'skills/bs-prdefine/SKILL.md'), 'visible worktree-only override\n');
  assert.deepEqual(inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision }), expected);
});

test('hidden worktree bytes and modes cannot enter a managed artifact', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const revision = managedRevision(source);
  const expected = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  const hidden = spawnSync('/usr/bin/git', ['-C', source, 'update-index', '--assume-unchanged', 'skills/bs-prdefine/SKILL.md'], { encoding: 'utf8' });
  assert.equal(hidden.status, 0, hidden.stderr);
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nHidden local override.\n`);
  chmodSync(join(source, 'skills/bs-prdefine'), 0o700);
  chmodSync(skillPath, 0o600);
  const status = spawnSync('/usr/bin/git', ['-C', source, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, '');
  assert.deepEqual(inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision }), expected);
  const fixture = makeManagedHome(root, 'better-skills');
  const plan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision, now: '2026-07-20T00:00:00.000Z',
  });
  applyManagedPlan(plan, plan.plan_hash);
  const deployed = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  assert.doesNotMatch(readFileSync(deployed, 'utf8'), /Hidden local override/u);
  assert.equal(lstatSync(dirname(deployed)).mode & 0o777, 0o755);
  assert.equal(lstatSync(deployed).mode & 0o777, 0o644);
});

test('Git smudge filters cannot alter managed source authority bytes', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  writeFileSync(join(source, '.gitattributes'), '*.fixture filter=fixture\nexport.fixture export-subst text eol=crlf\n');
  writeFileSync(join(source, 'tracked.fixture'), 'CANONICAL\n');
  writeFileSync(join(source, 'export.fixture'), 'revision=$Format:%H$\n');
  for (const args of [
    ['-C', source, 'config', 'filter.fixture.clean', "sed 's/SMUDGED/CANONICAL/'"],
    ['-C', source, 'config', 'filter.fixture.smudge', "sed 's/CANONICAL/SMUDGED/'"],
    ['-C', source, 'config', 'filter.fixture.required', 'true'],
    ['-C', source, 'add', '.gitattributes', 'tracked.fixture', 'export.fixture'],
    ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'add filtered source'],
  ]) {
    const result = spawnSync('/usr/bin/git', args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  attestManagedRevision(source);
  const revision = managedRevision(source);
  const canonical = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
  rmSync(join(source, 'tracked.fixture'));
  const checkout = spawnSync('/usr/bin/git', ['-C', source, 'checkout', '--', 'tracked.fixture'], { encoding: 'utf8' });
  assert.equal(checkout.status, 0, checkout.stderr);
  assert.equal(readFileSync(join(source, 'tracked.fixture'), 'utf8'), 'SMUDGED\n');
  const status = spawnSync('/usr/bin/git', ['-C', source, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, '');
  assert.deepEqual(inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision }), canonical);
  const fixture = makeManagedHome(root, 'better-skills');
  const plan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision, now: '2026-07-20T00:00:00.000Z',
  });
  applyManagedPlan(plan, plan.plan_hash);
  const artifact = join(
    plan.control.root, 'artifacts', plan.source.tree_digest.slice('sha256:'.length), 'repo/export.fixture',
  );
  assert.equal(readFileSync(artifact, 'utf8'), 'revision=$Format:%H$\n');
});

test('Git replacement refs cannot alter managed source authority bytes', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const revision = managedRevision(source);
  const canonical = inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision });
  const original = spawnSync('/usr/bin/git', [
    '-C', source, 'rev-parse', `${revision}:skills/bs-prdefine/SKILL.md`,
  ], { encoding: 'utf8' });
  assert.equal(original.status, 0, original.stderr);
  const replacement = spawnSync('/usr/bin/git', ['-C', source, 'hash-object', '-w', '--stdin'], {
    encoding: 'utf8', input: 'replacement bytes that are not a valid Skill\n',
  });
  assert.equal(replacement.status, 0, replacement.stderr);
  const installed = spawnSync('/usr/bin/git', [
    '-C', source, 'replace', original.stdout.trim(), replacement.stdout.trim(),
  ], { encoding: 'utf8' });
  assert.equal(installed.status, 0, installed.stderr);
  const replaced = spawnSync('/usr/bin/git', [
    '-C', source, 'cat-file', 'blob', original.stdout.trim(),
  ], { encoding: 'utf8' });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /replacement bytes/u);
  assert.deepEqual(inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision }), canonical);
});

test('remote-tracking attestation drift after planning blocks apply before mutation', (t) => {
  const { source, fixture, plan } = planned(t);
  const removed = spawnSync('/usr/bin/git', [
    '-C', source, 'update-ref', '-d', 'refs/remotes/origin/main',
  ], { encoding: 'utf8' });
  assert.equal(removed.status, 0, removed.stderr);
  assert.throws(() => applyManagedPlan(plan, plan.plan_hash), /origin remote-tracking ref/u);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'UNMANAGED');
  assert.equal(existsSync(join(fixture.skillsRoot, 'bs-prdefine/SKILL.md')), true);
});

test('managed plan applies from a clean Git linked worktree without hashing its .git pointer', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const linked = join(root, 'linked-worktree');
  const added = spawnSync('/usr/bin/git', ['-C', source, 'worktree', 'add', '--detach', linked, 'HEAD'], { encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  const fixture = makeManagedHome(root, 'better-skills');
  const revision = managedRevision(linked);
  const plan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: linked,
    revision, now: '2026-07-20T00:00:00.000Z',
  });
  assert.equal(applyManagedPlan(plan, plan.plan_hash).status, 'FILESYSTEM_READY');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
});

test('managed gateway lifecycle is deterministic across restrictive umasks', (t) => {
  const originalUmask = process.umask();
  try {
    process.umask(0o022);
    const root = makeManagedRoot();
    t.after(() => removeManagedRoot(root));
    const source = makeManagedSource(root, 'loopos');
    const fixture = makeManagedHome(root, 'loopos');
    const plan = compileManagedPlan({
      collectionId: 'loopos', home: fixture.home, sourceRoot: source,
      revision: managedRevision(source), now: '2026-07-20T00:00:00.000Z',
    });
    process.umask(0o077);
    assert.equal(applyManagedPlan(plan, plan.plan_hash).status, 'FILESYSTEM_READY');
    process.umask(0o022);
    assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).status, 'FILESYSTEM_READY');
    process.umask(0o077);
    assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).status, 'FILESYSTEM_READY');
    const collection = join(fixture.skillsRoot, 'loopos');
    assert.equal(lstatSync(collection).mode & 0o777, 0o755);
    assert.equal(lstatSync(join(collection, 'loopos')).mode & 0o777, 0o755);
    assert.equal(lstatSync(join(collection, 'loopos/SKILL.md')).mode & 0o777, 0o644);
    assert.equal(lstatSync(join(collection, 'loopos/loopos-runtime.json')).mode & 0o777, 0o600);
  } finally { process.umask(originalUmask); }
});

test('managed apply preserves an unowned conflicting staging root', (t) => {
  const { fixture, plan } = planned(t, 'loopos');
  const stageRoot = join(
    fixture.home, '.agents/.skills-refiner-stage',
    `${plan.collection_id}-${plan.plan_hash.slice(7, 19)}`,
  );
  mkdirSync(stageRoot, { recursive: true });
  const marker = join(stageRoot, 'user-owned-marker.txt');
  writeFileSync(marker, 'preserve\n');
  assert.throws(() => applyManagedPlan(plan, plan.plan_hash), /staging root already exists/u);
  assert.equal(readFileSync(marker, 'utf8'), 'preserve\n');
});

test('managed status detects and repair restores collection root mode drift', (t) => {
  const { fixture, plan } = planned(t, 'loopos');
  const applied = applyManagedPlan(plan, plan.plan_hash);
  chmodSync(join(fixture.skillsRoot, 'loopos'), 0o700);
  const drifted = statusManagedCollection({ collectionId: 'loopos', home: fixture.home });
  assert.equal(drifted.issues.includes('COLLECTION_ROOT_MODE_DRIFT'), true);
  repairManagedCollection({ collectionId: 'loopos', home: fixture.home, confirmation: applied.operation_id });
  assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).status, 'FILESYSTEM_READY');
  assert.equal(lstatSync(join(fixture.skillsRoot, 'loopos')).mode & 0o777, 0o755);
});

test('managed status rejects hidden Git metadata and unsafe artifact root modes', (t) => {
  const { fixture, plan } = planned(t, 'loopos');
  applyManagedPlan(plan, plan.plan_hash);
  const artifactRoot = join(plan.control.root, 'artifacts', plan.source.tree_digest.slice(7), 'repo');
  chmodSync(artifactRoot, 0o750);
  assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).status, 'FILESYSTEM_READY');
  chmodSync(artifactRoot, 0o777);
  assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).issues.includes('ARTIFACT_ROOT_MODE_UNSAFE'), true);
  chmodSync(artifactRoot, 0o700);
  mkdirSync(join(artifactRoot, '.git'));
  assert.equal(statusManagedCollection({ collectionId: 'loopos', home: fixture.home }).issues.includes('ARTIFACT_CONTAINS_GIT_METADATA'), true);
});

test('status skips a planned exposure after that Agent root is removed', (t) => {
  const { fixture, plan } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  rmSync(fixture.agentRoots[0], { recursive: true });
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.issues.some((issue) => issue.startsWith('AGENT_EXPOSURE_DRIFT:')), false);
});

test('source and deployed identity apply the same bounded Finder metadata policy', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  writeFileSync(join(source, 'skills/bs-prdefine/.DS_Store'), 'source host metadata\n');
  const committed = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'add', 'skills/bs-prdefine/.DS_Store',
  ], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  const commit = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', 'add source host metadata',
  ], { encoding: 'utf8' });
  assert.equal(commit.status, 0, commit.stderr);
  attestManagedRevision(source);
  const fixture = makeManagedHome(root, 'better-skills');
  const plan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T00:00:00.000Z',
  });
  assert.equal(applyManagedPlan(plan, plan.plan_hash).status, 'FILESYSTEM_READY');
  assert.equal(existsSync(join(fixture.skillsRoot, 'better-skills/bs-prdefine/.DS_Store')), true);
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
});

test('plan moves only qualified active members and preserves ambiguous historical names', (t) => {
  const { plan } = planned(t);
  assert.equal(plan.source.members.length, 14);
  assert.equal(plan.legacy.length, 13);
  assert.equal(plan.projections.length, 26);
  assert.equal(plan.preserved_collisions.length, 14);
  assert.equal(plan.agent_roots.length, 2);
  assert.deepEqual(plan.receipt.history, {
    entry_count: 20,
    first_installed_at: '2026-03-01T00:00:00.000Z',
    last_updated_at: '2026-07-13T00:00:00.000Z',
  });
  assert.deepEqual(plan.target.exposure, {
    type: 'collection', name: 'better-skills', global_projection: null,
    global_raw_target: null, agent_raw_target: '../../.agents/skills/better-skills',
  });
});

test('apply publishes a real collection, shared resources, catalog anchor, and bounded projections', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  assert.equal(applied.status, 'FILESYSTEM_READY');
  const collection = join(fixture.skillsRoot, 'better-skills');
  assert.equal(lstatSync(collection).isDirectory(), true);
  assert.equal(existsSync(join(collection, 'SKILL.md')), false);
  assert.equal(existsSync(join(collection, 'bs-visual-design/SKILL.md')), false);
  assert.equal(existsSync(join(collection, 'docs/patterns/README.md')), true);
  assert.equal(existsSync(join(collection, 'docs/research/README.md')), true);
  assert.equal(existsSync(join(collection, 'tools/check-patterns.sh')), true);
  assert.equal(existsSync(join(collection, 'skills.json')), true);
  const relocatedReference = join(collection, 'bs-skill-forge/references/tdd-for-skills.md');
  assert.equal(existsSync(relocatedReference), true);
  assert.match(readFileSync(relocatedReference, 'utf8'), /\]\(\.\.\/\.\.\/docs\/patterns\/README\.md\)/u);
  assert.doesNotMatch(readFileSync(relocatedReference, 'utf8'), /\]\(\.\.\/\.\.\/\.\.\/docs\/patterns\/README\.md\)/u);
  for (const member of fixture.activeMembers) assert.equal(existsSync(join(fixture.skillsRoot, member.name)), false);
  for (const root of fixture.agentRoots) {
    assert.equal(readlinkSync(join(root, 'better-skills')), '../../.agents/skills/better-skills');
    for (const alias of fixture.aliases) assert.equal(readlinkSync(join(root, alias)), `../../.agents/skills/${alias}`);
  }
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.member_count, 14);
  const catalog = JSON.parse(readFileSync(join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json'), 'utf8'));
  assert.equal(catalog.collections['better-skills'].operation_id, applied.operation_id);
  assert.equal(catalog.collections['better-skills'].source.resolved_revision, plan.source.revision);
  assert.equal(catalog.collections['better-skills'].lifecycle.receipt_history.entry_count, 20);
  assert.equal(status.source.repository_id, 'yknothing/better-skills');
  assert.deepEqual(status.source.upstream_release, {
    status: 'declared', value: '0.2.0-dev', source_path: 'skills.json',
    source_digest: plan.source.manifest_digest, extraction: 'json_root_version',
  });
  assert.equal(status.lifecycle.current_generation_activated_at !== null, true);
});

test('catalog content and materialized view are part of exact READY identity', (t) => {
  const { fixture, plan } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  const catalogPath = join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json');
  const viewPath = join(fixture.home, '.agents/skill-control/catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  catalog.collections['better-skills'].source.resolved_revision = '0'.repeat(40);
  catalog.collections['better-skills'].recovery_plan = join(fixture.home, 'wrong-plan.json');
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
  unlinkSync(viewPath);
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'DRIFTED');
  assert.equal(status.issues.includes('CATALOG_ENTRY_IDENTITY_DRIFT'), true);
  assert.equal(status.issues.includes('CATALOG_SOURCE_DRIFT'), true);
  assert.equal(status.issues.includes('CATALOG_VIEW_MISSING'), true);
});

test('status ignores nested Finder metadata but no other unknown member entry', (t) => {
  const { fixture, plan } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  const member = join(fixture.skillsRoot, 'better-skills/bs-prdefine');
  writeFileSync(join(member, '.DS_Store'), 'host metadata\n');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
  writeFileSync(join(member, '.unexpected'), 'not host metadata\n');
  const drift = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(drift.status, 'DRIFTED');
  assert.equal(drift.issues.includes('MEMBER_DRIFT:bs-prdefine'), true);
});

test('repair reconstructs a deleted catalog and proves the full post-state', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  rmSync(join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json'));
  rmSync(join(fixture.home, '.agents/skill-control/catalog.json'));
  const repaired = repairManagedCollection({ collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id });
  assert.equal(repaired.status, 'FILESYSTEM_READY');
  assert.equal(repaired.mutation_occurred, true);
  assert.equal(repaired.repaired.includes('catalog'), true);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
});

test('catalog deletion, index, artifact, resource, quarantine, and recovery drift are observable', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const catalogPath = join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json');
  const catalogBytes = readFileSync(catalogPath);
  rmSync(catalogPath);
  let status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.issues.includes('ORPHANED_CATALOG'), true);
  writeFileSync(catalogPath, catalogBytes);
  chmodSync(catalogPath, 0o600);

  const collection = join(fixture.skillsRoot, 'better-skills');
  const indexPath = join(collection, 'INDEX.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  index.source.resolved_revision = '0'.repeat(40);
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).issues.includes('INDEX_IDENTITY_DRIFT'), true);

  const artifact = join(fixture.home, `.agents/skill-control/collections/better-skills/artifacts/${plan.source.tree_digest.slice(7)}/repo/tampered.txt`);
  writeFileSync(artifact, 'tampered\n');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).issues.includes('ARTIFACT_IDENTITY_DRIFT'), true);

  writeFileSync(join(collection, 'docs/patterns/README.md'), 'tampered\n');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).issues.includes('RESOURCE_DRIFT:docs/patterns'), true);

  const quarantineSkill = join(fixture.home, `.agents/skills-quarantine/collections/${applied.operation_id}/skills/bs-prdefine/tampered.txt`);
  const recoverySkill = join(fixture.home, `Library/Application Support/skills-refiner/recovery/operations/${applied.operation_id}/pre-state/skills/bs-prdefine/tampered.txt`);
  writeFileSync(quarantineSkill, 'tampered\n');
  writeFileSync(recoverySkill, 'tampered\n');
  status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.issues.includes('QUARANTINE_DRIFT:bs-prdefine'), true);
  assert.equal(status.issues.includes('RECOVERY_DRIFT:bs-prdefine'), true);
});

test('gateway locator drift is observable', (t) => {
  const { fixture, plan } = planned(t, 'langcraft');
  applyManagedPlan(plan, plan.plan_hash);
  writeFileSync(join(fixture.skillsRoot, 'langcraft/langcraft/langcraft-runtime.json'), '{}\n');
  assert.equal(statusManagedCollection({ collectionId: 'langcraft', home: fixture.home }).issues.includes('LOCATOR_DRIFT'), true);
});

for (const collectionId of ['loopos', 'langcraft']) {
  test(`${collectionId} supports a same-name collection container and nested gateway`, (t) => {
    const { fixture, plan, source } = planned(t, collectionId);
    const applied = applyManagedPlan(plan, plan.plan_hash);
    assert.equal(existsSync(join(fixture.skillsRoot, collectionId, collectionId, 'SKILL.md')), true);
    assert.equal(existsSync(join(fixture.skillsRoot, collectionId, 'SKILL.md')), false);
    for (const root of fixture.agentRoots) {
      assert.equal(readlinkSync(join(root, collectionId)), `../../.agents/skills/${collectionId}/${collectionId}`);
    }
    assert.equal(statusManagedCollection({ collectionId, home: fixture.home }).status, 'FILESYSTEM_READY');
    const upgrade = compileManagedPlan({
      collectionId, home: fixture.home, sourceRoot: source,
      revision: managedRevision(source), now: '2026-07-20T01:00:00.000Z',
    });
    const activeExposurePaths = new Set(fixture.agentRoots.map((root) => join(root, collectionId)));
    assert.equal(upgrade.preserved_collisions.some(({ path }) => activeExposurePaths.has(path)), false);
    assert.equal(undoManagedOperation({ home: fixture.home, operationId: applied.operation_id, confirmation: applied.operation_id }).status, 'RESTORED');
  });
}

test('LangCraft preserves Better Skills prose-craft projections as a cross-repository name collision', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'langcraft');
  const fixture = makeManagedHome(root, 'langcraft');
  const receiptPath = join(fixture.home, '.agents/.skill-lock.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  receipt.skills['prose-craft'] = {
    ...receipt.skills['prose-craft'],
    source: 'yknothing/better-skills',
    sourceUrl: 'https://github.com/yknothing/better-skills.git',
    skillPath: 'skills/prose-craft/SKILL.md',
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const plan = compileManagedPlan({
    collectionId: 'langcraft', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T00:00:00.000Z',
  });
  assert.equal(plan.legacy.some(({ name }) => name === 'prose-craft'), false);
  assert.equal(plan.projections.some(({ name }) => name === 'prose-craft'), false);
  assert.equal(plan.preserved_collisions.some(({ scope, name, kind, relation }) => scope === 'global' && name === 'prose-craft' && kind === 'directory' && relation === 'other_repository_name'), true);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  assert.equal(applied.status, 'FILESYSTEM_READY');
  for (const agentRoot of fixture.agentRoots) {
    assert.equal(readlinkSync(join(agentRoot, 'prose-craft')), '../../.agents/skills/prose-craft');
  }
  const status = statusManagedCollection({ collectionId: 'langcraft', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.name_collisions.filter(({ name, relation, disposition }) => name === 'prose-craft' && relation === 'other_repository_name' && disposition === 'preserve').length, fixture.agentRoots.length + 1);
});

test('apply binds preserved collision targets into the immutable plan precondition', (t) => {
  const { fixture, plan } = planned(t);
  const collision = plan.preserved_collisions.find(({ scope, agent }) => scope === 'agent' && agent === 'claude');
  assert.equal(collision.target_status, 'missing');
  unlinkSync(collision.path);
  symlinkSync('../../.agents/skills/different-history', collision.path);
  assert.throws(() => applyManagedPlan(plan, plan.plan_hash), /installed state/u);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'UNMANAGED');
});

test('successor generation accepts only verified in-collection member digest changes for preserved symlinks', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  for (const root of fixture.agentRoots) {
    for (const alias of fixture.aliases) unlinkSync(join(root, alias));
  }
  const activePlan = applyProjectionFreeSuccessor(fixture, source);
  const claudeRoot = fixture.agentRoots[0];
  for (const member of activePlan.source.members) {
    symlinkSync(`../../.agents/skills/better-skills/${member.name}`, join(claudeRoot, member.name));
  }
  const sourceSkill = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(sourceSkill, `${readFileSync(sourceSkill, 'utf8')}\nSuccessor collision generation.\n`);
  commitManagedSource(source, 'successor collision generation');
  const successorPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T02:00:00.000Z',
  });
  const plannedMemberCollisions = successorPlan.preserved_collisions.filter(({ agent, name, target_status: targetStatus }) => (
    agent === 'claude' && activePlan.source.members.some((member) => member.name === name) && targetStatus === 'resolved'
  ));
  assert.equal(plannedMemberCollisions.length, activePlan.source.members.length);
  const plannedDigest = plannedMemberCollisions.find(({ name }) => name === 'bs-prdefine').target_tree_digest;
  applyManagedPlan(successorPlan, successorPlan.plan_hash);

  let status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.name_collision_status, 'OBSERVED');
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), false);
  const observedCollision = status.name_collisions.find(({ agent, name }) => agent === 'claude' && name === 'bs-prdefine');
  assert.notEqual(observedCollision.target_tree_digest, plannedDigest);
  const index = JSON.parse(readFileSync(join(fixture.skillsRoot, 'better-skills/INDEX.json'), 'utf8'));
  assert.equal(observedCollision.target_tree_digest, index.members.find(({ name }) => name === 'bs-prdefine').tree_digest);

  const deployedSkill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(deployedSkill, `${readFileSync(deployedSkill, 'utf8')}\nUntrusted member drift.\n`);
  status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'DRIFTED');
  assert.equal(status.issues.includes('MEMBER_DRIFT:bs-prdefine'), true);
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), true);
  assert.notEqual(
    status.name_collisions.find(({ agent, name }) => agent === 'claude' && name === 'bs-prdefine').target_tree_digest,
    index.members.find(({ name }) => name === 'bs-prdefine').tree_digest,
  );
});

test('successor generation still reports a preserved member symlink retarget', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  applyProjectionFreeSuccessor(fixture, source);
  const collisionPath = join(fixture.agentRoots[0], 'bs-prdefine');
  symlinkSync('../../.agents/skills/better-skills/bs-prdefine', collisionPath);
  const sourceSkill = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(sourceSkill, `${readFileSync(sourceSkill, 'utf8')}\nSuccessor retarget generation.\n`);
  commitManagedSource(source, 'successor retarget generation');
  const successorPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T02:00:00.000Z',
  });
  applyManagedPlan(successorPlan, successorPlan.plan_hash);
  unlinkSync(collisionPath);
  symlinkSync('../../.agents/skills/better-skills/bs-insight-product', collisionPath);
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), true);
});

test('successor generation still binds content at an external preserved symlink target', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  applyProjectionFreeSuccessor(fixture, source);
  const externalTarget = join(fixture.home, 'external-preserved-skill');
  mkdirSync(externalTarget);
  writeFileSync(join(externalTarget, 'SKILL.md'), 'external preserved bytes\n');
  symlinkSync('../../external-preserved-skill', join(fixture.agentRoots[0], 'bs-prdefine'));
  const sourceSkill = join(source, 'skills/bs-ui-master/SKILL.md');
  writeFileSync(sourceSkill, `${readFileSync(sourceSkill, 'utf8')}\nSuccessor external generation.\n`);
  commitManagedSource(source, 'successor external generation');
  const successorPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T02:00:00.000Z',
  });
  applyManagedPlan(successorPlan, successorPlan.plan_hash);
  let status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), false);
  writeFileSync(join(externalTarget, 'SKILL.md'), 'changed external preserved bytes\n');
  status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), true);
});

test('successor generation does not treat a managed member descendant as the member root', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  const sourceReference = join(source, 'skills/bs-prdefine/references/detail.md');
  mkdirSync(dirname(sourceReference), { recursive: true });
  writeFileSync(sourceReference, 'first descendant generation\n');
  commitManagedSource(source, 'member descendant baseline generation');
  const activePlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T01:00:00.000Z',
  });
  assert.equal(activePlan.projections.length, 0);
  applyManagedPlan(activePlan, activePlan.plan_hash);
  const collisionPath = join(fixture.agentRoots[0], 'bs-prdefine');
  symlinkSync('../../.agents/skills/better-skills/bs-prdefine/references', collisionPath);
  writeFileSync(sourceReference, 'second descendant generation\n');
  commitManagedSource(source, 'member descendant successor generation');
  assert.throws(() => compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source, revision: managedRevision(source),
  }), { code: 'upgrade_route_conflict' });
  assert.equal(readFileSync(join(collisionPath, 'detail.md'), 'utf8'), 'first descendant generation\n');
});

test('historical V2 profile remains interpretable and V2 to V4 undo restores the predecessor', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);

  const historicalProfile = structuredClone(firstPlan);
  historicalProfile.schema_version = MANAGED_COLLECTION_SCHEMAS.legacyPlan;
  delete historicalProfile.preserved_collisions;
  delete historicalProfile.source.remote_attestation;
  const historicalMembers = collectionSpec('better-skills').memberProfiles.find((profile) => profile.length === 9);
  historicalProfile.source.members = historicalMembers.map(({ name, sourcePath }, index) => ({
    name,
    source_path: sourcePath,
    tree_digest: `sha256:${String((index % 8) + 1).repeat(64)}`,
  }));
  historicalProfile.source.resources = historicalProfile.source.resources.slice(0, 1);
  historicalProfile.legacy = historicalProfile.legacy.filter(({ name }) => name === 'bs-social-card');
  historicalProfile.projections = historicalProfile.projections.filter(({ name }) => name === 'bs-social-card');
  historicalProfile.plan_hash = computeManagedPlanHash(historicalProfile);
  assert.doesNotThrow(() => validateManagedPlan(historicalProfile));
  assert.equal(historicalProfile.source.members.length, 9);
  assert.equal(historicalProfile.source.resources.length, 1);

  const firstV2Plan = structuredClone(firstPlan);
  firstV2Plan.schema_version = MANAGED_COLLECTION_SCHEMAS.legacyPlan;
  delete firstV2Plan.preserved_collisions;
  delete firstV2Plan.source.remote_attestation;
  firstV2Plan.plan_hash = computeManagedPlanHash(firstV2Plan);
  validateManagedPlan(firstV2Plan);
  const first = applyManagedPlan(firstV2Plan, firstV2Plan.plan_hash);
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nSecond generation.\n`);
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'second generation'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  const secondPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T01:00:00.000Z',
  });
  assert.equal(secondPlan.schema_version, MANAGED_COLLECTION_SCHEMAS.plan);
  assert.equal(secondPlan.legacy.length, 0);
  assert.equal(secondPlan.predecessor.operation_id, first.operation_id);
  assert.equal(secondPlan.predecessor.plan_hash, firstV2Plan.plan_hash);
  const second = applyManagedPlan(secondPlan, secondPlan.plan_hash);
  let status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.operation_id, second.operation_id);
  assert.equal(status.source.resolved_revision, secondPlan.source.revision);
  assert.equal(undoManagedOperation({ home: fixture.home, operationId: second.operation_id, confirmation: second.operation_id }).status, 'RESTORED');
  status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
  assert.equal(status.operation_id, first.operation_id);
  assert.equal(status.plan_hash, firstV2Plan.plan_hash);
  assert.equal(status.member_count, firstV2Plan.source.members.length);
  assert.equal(status.source.resolved_revision, firstV2Plan.source.revision);
  assert.equal(undoManagedOperation({ home: fixture.home, operationId: first.operation_id, confirmation: first.operation_id }).status, 'RESTORED');
});

test('equal bytes in an independent route still block a changed member', (t) => {
  const { source, plan, fixture: { home, skillsRoot, agentRoots } } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  const args = { collectionId: 'better-skills', sourceRoot: source, home };
  const name = 'bs-goal-loop';
  const target = join(plan.target.collection_root, name);
  const file = join(source, 'skills', name, 'SKILL.md');
  writeFileSync(file, readFileSync(file, 'utf8') + 'Updated instructions.');
  commitManagedSource(source, 'revise goal loop');
  symlinkSync(target, join(agentRoots[0], name));
  const gemini = join(home, '.gemini/skills', name);
  mkdirSync(dirname(gemini), { recursive: true });
  cpSync(target, join(skillsRoot, name), { recursive: true });
  const report = () => reviewManagedChanges(args).route_preflight;
  assert.deepEqual(report().blockers.map((b) => b.reason), ['independent_copy', 'missing_direct_link']);
  renameSync(join(skillsRoot, name), join(home, 'saved-goal'));
  symlinkSync('../missing', gemini);
  assert.equal(report().blockers[0].reason, 'unresolved_route');
  unlinkSync(gemini);
  symlinkSync(target, gemini);
  assert.equal(report().status, 'clear');
});

test('Better registry blocks shadowing routes, rechecks before apply and restores the fourteen-member plan', (t) => {
  const { source, plan, fixture: { home, skillsRoot, agentRoots } } = planned(t);
  const args = { collectionId: 'better-skills', sourceRoot: source, home };
  const first = applyManagedPlan(plan, plan.plan_hash);
  const name = 'bs-windows-health-audit';
  const separate = join(skillsRoot, name);
  mkdirSync(separate);
  writeFileSync(join(separate, 'SKILL.md'), 'independent copy');
  const registry = join(source, 'skills.json');
  const original = readFileSync(registry);
  const doc = JSON.parse(original);
  doc.skills['self-developed'][name] = { path: 'skills/' + name + '/SKILL.md' };
  writeFileSync(registry, JSON.stringify(doc));
  const member = join(source, 'skills', name);
  mkdirSync(join(member, 'scripts'), { recursive: true });
  writeFileSync(join(member, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Use when checking Windows.\n---\n[tool](scripts/check.sh)\n');
  writeFileSync(join(member, 'scripts/check.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const draft = reviewManagedChanges(args);
  assert.equal(draft.next, 'review_draft');
  assert.ok(draft.rows.some((r) => r.path === name + '/scripts/check.sh'));
  commitManagedSource(source, 'register Windows audit');
  const review = reviewManagedChanges(args);
  assert.equal(review.next, 'review_routes');
  assert.deepEqual(review.route_preflight.members, [name]);
  assert.deepEqual(review.route_preflight.blockers.map((b) => b.reason), ['independent_copy', 'missing_direct_link']);
  const compile = () => compileManagedPlan({ ...args, revision: managedRevision(source) });
  assert.throws(compile, { code: 'upgrade_route_conflict' });
  assert.equal(readFileSync(join(separate, 'SKILL.md'), 'utf8'), 'independent copy');
  const saved = join(home, 'saved-copy');
  renameSync(separate, saved);
  const direct = join(agentRoots[0], name);
  const target = join(plan.target.collection_root, name);
  symlinkSync(join(home, 'absent') + '/../.agents/skills/better-skills/' + name, direct);
  assert.throws(compile, { code: 'upgrade_route_conflict' });
  unlinkSync(direct);
  symlinkSync(target, direct);
  const nested = join(home, '.config/opencode/skills', name);
  mkdirSync(dirname(nested), { recursive: true });
  // OpenCode can load the nested collection without a direct link.
  assert.equal(reviewManagedChanges(args).next, 'review_upgrade');
  const next = compileManagedPlan({ ...args, revision: managedRevision(source) });
  assert.equal(next.source.members.length, 15);
  assert.equal(next.preserved_collisions.find((r) => r.path === direct).disposition, 'preserve');
  symlinkSync(saved, nested);
  assert.throws(() => applyManagedPlan(next, next.plan_hash), { code: 'upgrade_route_conflict' });
  assert.equal(statusManagedCollection(args).operation_id, first.operation_id);
  assert.equal(readlinkSync(nested), saved);
  unlinkSync(nested);
  const second = applyManagedPlan(next, next.plan_hash);
  const active = join(next.target.collection_root, name);
  assert.equal(statusManagedCollection(args).member_count, 15);
  assert.equal(statusManagedCollection(args).management_attention.some((a) => a.code === 'PRESERVED_COLLISION_SET_CHANGED'), false);
  assert.equal(readFileSync(join(direct, 'SKILL.md'), 'utf8'), readFileSync(join(active, 'SKILL.md'), 'utf8'));
  assert.equal(reviewManagedChanges(args).next, 'aligned');
  for (const root of agentRoots) {
    assert.equal(readFileSync(join(root, 'better-skills', name, 'scripts/check.sh'), 'utf8'), '#!/bin/sh\n');
  }
  unlinkSync(join(active, 'scripts/check.sh'));
  assert.equal(statusManagedCollection(args).status, 'DRIFTED');
  repairManagedCollection({ ...args, confirmation: second.operation_id });
  assert.ok(lstatSync(join(active, 'scripts/check.sh')).mode & 0o111);
  assert.equal(statusManagedCollection(args).status, 'FILESYSTEM_READY');
  doc.skills['self-developed'][name].path = 'skills/bs-goal-loop/SKILL.md';
  writeFileSync(registry, JSON.stringify(doc));
  commitManagedSource(source, 'redirect Windows registry entry');
  assert.throws(() => compileManagedPlan({ ...args, revision: managedRevision(source) }),
    { code: 'registry_profile_mismatch' });
  assert.equal(reviewManagedChanges(args).head_registry_matches_profile, false);
  writeFileSync(registry, original);
  commitManagedSource(source, 'drop Windows registry entry');
  assert.throws(() => compileManagedPlan({ ...args, revision: managedRevision(source) }),
    { code: 'registry_profile_reduction' });
  const reduced = reviewManagedChanges(args);
  assert.equal(reduced.head_registry_matches_profile, true);
  assert.equal(reduced.next, 'review_registry');
  assert.equal(undoManagedOperation({ home, operationId: second.operation_id, confirmation: second.operation_id }).status, 'RESTORED');
  assert.equal(statusManagedCollection(args).operation_id, first.operation_id);
  assert.equal(statusManagedCollection(args).member_count, 14);
  assert.equal(existsSync(active), false);
  assert.equal(readlinkSync(direct), target);
  assert.equal(readFileSync(join(saved, 'SKILL.md'), 'utf8'), 'independent copy');
});

test('Better plans retain exact 12- and 13-member profiles when adding bs-goal-loop', (t) => {
  const { plan } = planned(t);
  assert.equal(plan.source.members.length, 14);
  assert.deepEqual(plan.source.members.slice(-2).map(({ name }) => name), ['bs-uml-master', 'bs-goal-loop']);
  for (const count of [12, 13]) {
    const predecessorPlan = structuredClone(plan);
    predecessorPlan.source.members.length = count;
    const names = new Set(predecessorPlan.source.members.map(({ name }) => name));
    predecessorPlan.legacy = predecessorPlan.legacy.filter(({ name }) => names.has(name));
    predecessorPlan.projections = predecessorPlan.projections.filter(({ name }) => names.has(name));
    predecessorPlan.plan_hash = computeManagedPlanHash(predecessorPlan);
    assert.doesNotThrow(() => validateManagedPlan(predecessorPlan));
  }
  const invalid = structuredClone(plan);
  invalid.source.members.splice(-2, 1);
  invalid.plan_hash = computeManagedPlanHash(invalid);
  assert.throws(() => validateManagedPlan(invalid), /compatible packaging profile/u);
});

test('upgrade transaction explicitly adopts allowlisted installer metadata and undo restores it', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  const metadataPath = join(fixture.skillsRoot, 'better-skills/.better-skills.json');
  writeFileSync(metadataPath, '{"version":"fixture"}\n');

  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nUpgrade candidate.\n`);
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'upgrade candidate'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);

  const upgrade = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T03:00:00.000Z',
  });
  assert.deepEqual(upgrade.predecessor.accepted_drift, ['UNEXPECTED_COLLECTION_ENTRY:.better-skills.json']);
  const historicalV4Upgrade = structuredClone(upgrade);
  historicalV4Upgrade.schema_version = MANAGED_COLLECTION_SCHEMAS.priorPlan;
  delete historicalV4Upgrade.source.remote_attestation;
  historicalV4Upgrade.plan_hash = computeManagedPlanHash(historicalV4Upgrade);
  assert.doesNotThrow(() => validateManagedPlan(historicalV4Upgrade));
  const applied = applyManagedPlan(upgrade, upgrade.plan_hash);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
  assert.equal(existsSync(metadataPath), false);

  assert.equal(undoManagedOperation({
    home: fixture.home, operationId: applied.operation_id, confirmation: applied.operation_id,
  }).status, 'RESTORED');
  assert.equal(readFileSync(metadataPath, 'utf8'), '{"version":"fixture"}\n');
  const restored = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(restored.status, 'DRIFTED');
  assert.equal(restored.issues.includes('UNEXPECTED_COLLECTION_ENTRY:.better-skills.json'), true);
});

test('upgrade still refuses an unrecognized unexpected collection entry', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  writeFileSync(join(fixture.skillsRoot, 'better-skills/.unrecognized'), 'do not adopt\n');
  assert.throws(() => compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T03:10:00.000Z',
  }), /active generation is not upgradeable/u);
});

test('upgrade drops an absent Agent root from the new immutable projection profile', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  rmSync(fixture.agentRoots[0], { recursive: true });

  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nAgent scope refresh.\n`);
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'agent scope refresh'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);

  const upgrade = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T03:20:00.000Z',
  });
  assert.equal(upgrade.agent_roots.length, 1);
  assert.equal(upgrade.predecessor.exposures.filter(({ scope }) => scope === 'agent').length, 1);
  applyManagedPlan(upgrade, upgrade.plan_hash);
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(', '));
});

test('second-generation catalog reconstruction preserves exact durable lifecycle timestamps', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nLifecycle reconstruction fixture.\n`);
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'lifecycle reconstruction fixture'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  const secondPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T01:30:00.000Z',
  });
  const second = applyManagedPlan(secondPlan, secondPlan.plan_hash);
  const catalogPath = join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json');
  const viewPath = join(fixture.home, '.agents/skill-control/catalog.json');
  const before = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const lifecycle = before.collections['better-skills'].lifecycle;
  assert.notEqual(lifecycle.first_activated_at, lifecycle.current_generation_activated_at);
  rmSync(catalogPath);
  rmSync(viewPath);
  const repaired = repairManagedCollection({ collectionId: 'better-skills', home: fixture.home, confirmation: second.operation_id });
  assert.equal(repaired.status, 'FILESYSTEM_READY');
  const after = JSON.parse(readFileSync(catalogPath, 'utf8'));
  assert.deepEqual(after.collections['better-skills'].lifecycle, lifecycle);
  assert.equal(after.updated_at, before.updated_at);
  assert.deepEqual(JSON.parse(readFileSync(viewPath, 'utf8')), after);
});

for (const phase of ['after_first_legacy_quarantine', 'after_catalog_publish']) {
  test(`interrupted managed upgrade ${phase} discovers the new operation and restores predecessor`, (t) => {
    const { fixture, plan: firstPlan, source, root } = planned(t);
    const first = applyManagedPlan(firstPlan, firstPlan.plan_hash);
    const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
    writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nUpgrade fault fixture.\n`);
    const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'upgrade fault fixture'], { encoding: 'utf8' });
    assert.equal(committed.status, 0, committed.stderr);
    attestManagedRevision(source);
    const upgrade = compileManagedPlan({ collectionId: 'better-skills', home: fixture.home, sourceRoot: source, revision: managedRevision(source), now: `2026-07-20T02:00:0${phase === 'after_catalog_publish' ? '1' : '0'}.000Z` });
    const planPath = join(root, `upgrade-${phase}.json`);
    writeFileSync(planPath, `${JSON.stringify(upgrade, null, 2)}\n`);
    const launcher = fileURLToPath(new URL('../bin/skills-refiner', import.meta.url));
    const killed = spawnSync(launcher, ['collection', 'apply', '--plan', planPath, '--confirm', upgrade.plan_hash, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fixture.home, SKILLS_REFINER_NODE_BIN: process.execPath, SKILLS_REFINER_TEST_ALLOW_FAULTS: '1', SKILLS_REFINER_TEST_KILL_PHASE: phase },
    });
    assert.equal(killed.signal, 'SIGKILL');
    const interrupted = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
    const upgradeId = `better-skills-${upgrade.plan_hash.slice(7, 19)}`;
    assert.equal(interrupted.status, 'RECOVERY_REQUIRED');
    assert.equal(interrupted.operation_id, upgradeId);
    assert.equal(recoverManagedOperation({ home: fixture.home, operationId: upgradeId, confirmation: upgradeId }).status, 'RESTORED_PRESTATE');
    const restored = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
    assert.equal(restored.status, 'FILESYSTEM_READY', restored.issues.join(', '));
    assert.equal(restored.operation_id, first.operation_id);
  });
}

test('catalog preserves multiple collections and undo removes only its active entry', (t) => {
  const { fixture, plan: betterPlan, root } = planned(t);
  const better = applyManagedPlan(betterPlan, betterPlan.plan_hash);
  const loopSource = makeManagedSource(join(root, 'loop-source'), 'loopos');
  const receiptPath = join(fixture.home, '.agents/.skill-lock.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const loopSpec = collectionSpec('loopos');
  for (const member of loopSpec.members.slice(0, -1)) {
    const path = join(fixture.skillsRoot, member.name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), `---\nname: ${member.name}\ndescription: Use when testing managed collection member ${member.name}.\n---\n\n# ${member.name}\n`);
    receipt.skills[member.name] = {
      source: loopSpec.repositoryId, sourceType: 'github', sourceUrl: loopSpec.sourceUrl,
      skillPath: `${member.sourcePath}/SKILL.md`, skillFolderHash: 'c'.repeat(64),
      installedAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-07-20T00:00:00.000Z',
    };
    for (const rootPath of fixture.agentRoots) symlinkSync(`../../.agents/skills/${member.name}`, join(rootPath, member.name));
  }
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const loopPlan = compileManagedPlan({ collectionId: 'loopos', home: fixture.home, sourceRoot: loopSource, revision: managedRevision(loopSource), now: '2026-07-20T03:00:00.000Z' });
  const loop = applyManagedPlan(loopPlan, loopPlan.plan_hash);
  const catalogPath = join(fixture.home, 'Library/Application Support/skills-refiner/catalog.json');
  let catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  assert.deepEqual(Object.keys(catalog.collections).sort(), ['better-skills', 'loopos']);
  assert.equal(undoManagedOperation({ home: fixture.home, operationId: loop.operation_id, confirmation: loop.operation_id }).status, 'RESTORED');
  catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  assert.deepEqual(Object.keys(catalog.collections), ['better-skills']);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).operation_id, better.operation_id);
});

test('missing member repair and exact undo restore the observed pre-state', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  rmSync(join(fixture.skillsRoot, 'better-skills/bs-prdefine'), { recursive: true });
  const drift = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(drift.status, 'DRIFTED');
  assert.equal(drift.issues.includes('MISSING_COLLECTION_ENTRY:bs-prdefine'), true);
  const repaired = repairManagedCollection({ collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id });
  assert.equal(repaired.status, 'FILESYSTEM_READY');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
  const undone = undoManagedOperation({ home: fixture.home, operationId: applied.operation_id, confirmation: applied.operation_id });
  assert.equal(undone.status, 'RESTORED');
  for (const member of fixture.activeMembers) assert.equal(existsSync(join(fixture.skillsRoot, member.name, 'SKILL.md')), true);
  for (const root of fixture.agentRoots) {
    assert.equal(existsSync(join(root, 'better-skills')), false);
    for (const alias of fixture.aliases) assert.equal(lstatSync(join(root, alias)).isSymbolicLink(), true);
  }
});

test('missing shared resource is repaired by exact collection replacement', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  rmSync(join(fixture.skillsRoot, 'better-skills/docs'), { recursive: true });
  const drift = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(drift.issues.includes('RESOURCE_MISSING_OR_INVALID:docs/patterns'), true);
  const repaired = repairManagedCollection({ collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id });
  assert.equal(repaired.status, 'FILESYSTEM_READY');
  assert.equal(existsSync(join(fixture.skillsRoot, 'better-skills/docs/patterns/README.md')), true);
});

test('member drift repair preserves the observed collection and restores immutable artifact bytes', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const collection = join(fixture.skillsRoot, 'better-skills');
  const skill = join(collection, 'bs-prdefine/SKILL.md');
  const expected = readFileSync(skill, 'utf8');
  writeFileSync(skill, `${expected}\nLocal branch marker that must survive in quarantine.\n`);
  const drift = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(drift.status, 'DRIFTED');
  assert.equal(drift.issues.includes('MEMBER_DRIFT:bs-prdefine'), true);

  const repaired = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
  });
  assert.equal(repaired.schema_version, 'skills-refiner.collection.repair.v3');
  assert.equal(repaired.status, 'FILESYSTEM_READY');
  assert.match(repaired.repair_id, /^repair-/u);
  assert.match(repaired.pre_state_manifest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(repaired.artifact_digest, plan.source.tree_digest);
  assert.equal(readFileSync(skill, 'utf8'), expected);
  assert.match(
    readFileSync(join(repaired.quarantined_pre_state, 'bs-prdefine/SKILL.md'), 'utf8'),
    /Local branch marker that must survive in quarantine/u,
  );
  const generation = JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/operation.json`,
  ), 'utf8'));
  assert.equal(generation.state, 'COMMITTED');
  const repair = JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/repairs/${repaired.repair_id}/repair.json`,
  ), 'utf8'));
  assert.equal(repair.state, 'COMMITTED');
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
});

test('repeated member drift repairs retain every unique pre-state without path conflicts', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  const expected = readFileSync(skill, 'utf8');
  const quarantines = [];
  for (const marker of ['first retained drift', 'second retained drift', 'third retained drift']) {
    writeFileSync(skill, `${expected}\n${marker}\n`);
    const repaired = repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
    });
    quarantines.push(repaired.quarantined_pre_state);
    assert.match(readFileSync(join(repaired.quarantined_pre_state, 'bs-prdefine/SKILL.md'), 'utf8'), new RegExp(marker, 'u'));
    assert.equal(readFileSync(skill, 'utf8'), expected);
  }
  assert.equal(new Set(quarantines).size, 3);
  assert.equal(quarantines.every((path) => existsSync(path)), true);
  const noop = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
  });
  assert.equal(noop.mutation_occurred, false);
  assert.equal(noop.repair_id, null);
});

for (const mutation of ['delete', 'tamper']) {
  test(`committed repair quarantine ${mutation} is observable and blocks further repair`, (t) => {
    const { fixture, plan } = planned(t);
    const applied = applyManagedPlan(plan, plan.plan_hash);
    const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nRetained repair evidence.\n`);
    const repaired = repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
    });
    if (mutation === 'delete') rmSync(repaired.quarantined_pre_state, { recursive: true });
    else writeFileSync(join(repaired.quarantined_pre_state, 'bs-prdefine/tampered.txt'), 'drift\n');
    const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
    assert.equal(status.status, 'DRIFTED');
    assert.equal(status.issues.includes(`REPAIR_QUARANTINE_MISSING_OR_DRIFT:${repaired.repair_id}`), true);
    assert.throws(
      () => repairManagedCollection({
        collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
      }),
      /REPAIR_QUARANTINE_MISSING_OR_DRIFT/u,
    );
  });
}

test('an orphaned controller-named repair stage is visible and never deleted implicitly', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nDrift beside orphan stage.\n`);
  const orphanId = 'repair-00000000-0000-4000-8000-000000000001';
  const marker = join(
    fixture.home, `.agents/.skills-refiner-repair/${applied.operation_id}/${orphanId}/better-skills/marker.txt`,
  );
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, 'preserve orphan evidence\n');
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'DRIFTED');
  assert.equal(status.issues.includes(`ORPHAN_REPAIR_STAGE:${orphanId}`), true);
  assert.throws(
    () => repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
    }),
    /ORPHAN_REPAIR_STAGE/u,
  );
  assert.equal(readFileSync(marker, 'utf8'), 'preserve orphan evidence\n');
});

test('a terminal repair stage-root residue is safely converged by explicit repair', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nTerminal cleanup fixture.\n`);
  const first = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
  });
  const recordPath = join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/repairs/${first.repair_id}/repair.json`,
  );
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  mkdirSync(dirname(record.stage_path), { recursive: true });
  const drift = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(drift.issues.includes(`REPAIR_STAGE_RESIDUE:${first.repair_id}`), true);
  const cleaned = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
  });
  assert.equal(cleaned.status, 'FILESYSTEM_READY');
  assert.equal(cleaned.repair_id, null);
  assert.equal(cleaned.repaired.includes(`repair_stage:${first.repair_id}`), true);
  assert.equal(existsSync(dirname(record.stage_path)), false);
});

test('recover on a healthy committed generation is an exact zero-mutation no-op', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const collection = join(fixture.skillsRoot, 'better-skills');
  const activePath = join(fixture.home, '.agents/skill-control/collections/better-skills/active.json');
  const activeBefore = readFileSync(activePath);
  const memberBefore = readFileSync(join(collection, 'bs-prdefine/SKILL.md'));
  const recovered = recoverManagedOperation({
    home: fixture.home, operationId: applied.operation_id, confirmation: applied.operation_id,
  });
  assert.equal(recovered.status, 'FILESYSTEM_READY');
  assert.equal(recovered.mutation_occurred, false);
  assert.deepEqual(readFileSync(activePath), activeBefore);
  assert.deepEqual(readFileSync(join(collection, 'bs-prdefine/SKILL.md')), memberBefore);
});

test('member repair refuses artifact drift before creating a WAL or moving the active collection', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nObserved drift must remain active.\n`);
  const artifact = join(
    fixture.home, `.agents/skill-control/collections/better-skills/artifacts/${plan.source.tree_digest.slice(7)}/repo/tampered.txt`,
  );
  writeFileSync(artifact, 'untrusted artifact mutation\n');
  assert.throws(
    () => repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
    }),
    /ARTIFACT_IDENTITY_DRIFT/u,
  );
  assert.match(readFileSync(skill, 'utf8'), /Observed drift must remain active/u);
  assert.equal(existsSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/repairs`,
  )), false);
  const generation = JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/operation.json`,
  ), 'utf8'));
  assert.equal(generation.state, 'COMMITTED');
});

test('repair publish failure compensates the exact pre-state and leaves generation committed', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nExact pre-state compensation marker.\n`);
  assert.throws(
    () => repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
      faultPhase: 'before_repair_publish',
    }),
    /injected fault/u,
  );
  assert.match(readFileSync(skill, 'utf8'), /Exact pre-state compensation marker/u);
  const generation = JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/operation.json`,
  ), 'utf8'));
  assert.equal(generation.state, 'COMMITTED');
  const repairRoots = readdirSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/repairs`,
  ));
  assert.equal(repairRoots.length, 1);
  const repair = JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/repairs/${repairRoots[0]}/repair.json`,
  ), 'utf8'));
  assert.equal(repair.state, 'ROLLED_BACK');
  const retried = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
  });
  assert.equal(retried.status, 'FILESYSTEM_READY');
  assert.notEqual(retried.repair_id, repair.repair_id);
});

for (const phase of MANAGED_REPAIR_FAULT_PHASES) {
  test(`SIGKILL ${phase} leaves an independently resumable repair WAL`, (t) => {
    const { fixture, plan } = planned(t);
    const applied = applyManagedPlan(plan, plan.plan_hash);
    const skill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
    const expected = readFileSync(skill, 'utf8');
    writeFileSync(skill, `${expected}\nKilled repair marker for ${phase}.\n`);
    const marker = join(fixture.home, `.agents/.skills-refiner-repair/${applied.operation_id}/user-owned-marker/keep.txt`);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, 'do not delete\n');
    const launcher = fileURLToPath(new URL('../bin/skills-refiner', import.meta.url));
    const killed = spawnSync(launcher, [
      'collection', 'repair', 'better-skills', '--confirm', applied.operation_id, '--json',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: fixture.home, SKILLS_REFINER_NODE_BIN: process.execPath,
        SKILLS_REFINER_TEST_ALLOW_FAULTS: '1', SKILLS_REFINER_TEST_KILL_PHASE: phase,
      },
    });
    assert.equal(killed.signal, 'SIGKILL');
    const generation = JSON.parse(readFileSync(join(
      fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}/operation.json`,
    ), 'utf8'));
    assert.equal(generation.state, 'COMMITTED');
    const interrupted = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
    assert.equal(interrupted.status, 'RECOVERY_REQUIRED');
    assert.equal(interrupted.issues.some((issue) => issue.startsWith('REPAIR_ATTEMPT_PENDING:')), true);
    const resumed = repairManagedCollection({
      collectionId: 'better-skills', home: fixture.home, confirmation: applied.operation_id,
    });
    assert.equal(resumed.status, 'FILESYSTEM_READY');
    assert.equal(readFileSync(skill, 'utf8'), expected);
    assert.equal(readFileSync(marker, 'utf8'), 'do not delete\n');
    assert.equal(existsSync(resumed.quarantined_pre_state), true);
    assert.equal(readdirSync(dirname(dirname(marker))).some((name) => name.startsWith('repair-')), false);
  });
}

test('successor-generation repair crash resumes without rolling back the installed generation', (t) => {
  const { fixture, plan: firstPlan, source } = planned(t);
  applyManagedPlan(firstPlan, firstPlan.plan_hash);
  const sourceSkill = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(sourceSkill, `${readFileSync(sourceSkill, 'utf8')}\nSuccessor generation content.\n`);
  const committed = spawnSync('/usr/bin/git', [
    '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-am', 'successor repair fixture',
  ], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  const secondPlan = compileManagedPlan({
    collectionId: 'better-skills', home: fixture.home, sourceRoot: source,
    revision: managedRevision(source), now: '2026-07-20T04:00:00.000Z',
  });
  const second = applyManagedPlan(secondPlan, secondPlan.plan_hash);
  const deployedSkill = join(fixture.skillsRoot, 'better-skills/bs-prdefine/SKILL.md');
  writeFileSync(deployedSkill, `${readFileSync(deployedSkill, 'utf8')}\nSuccessor drift.\n`);
  const launcher = fileURLToPath(new URL('../bin/skills-refiner', import.meta.url));
  const killed = spawnSync(launcher, [
    'collection', 'repair', 'better-skills', '--confirm', second.operation_id, '--json',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env, HOME: fixture.home, SKILLS_REFINER_NODE_BIN: process.execPath,
      SKILLS_REFINER_TEST_ALLOW_FAULTS: '1', SKILLS_REFINER_TEST_KILL_PHASE: 'after_repair_quarantine',
    },
  });
  assert.equal(killed.signal, 'SIGKILL');
  const activePath = join(fixture.home, '.agents/skill-control/collections/better-skills/active.json');
  assert.equal(JSON.parse(readFileSync(activePath, 'utf8')).operation_id, second.operation_id);
  assert.equal(JSON.parse(readFileSync(join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${second.operation_id}/operation.json`,
  ), 'utf8')).state, 'COMMITTED');
  const repairLedgerRoot = join(
    fixture.home, `.agents/skill-control/collections/better-skills/operations/${second.operation_id}/repairs`,
  );
  const pendingRepairId = readdirSync(repairLedgerRoot)[0];
  const pendingRepairPath = join(repairLedgerRoot, pendingRepairId, 'repair.json');
  const activeBeforeWrongRecover = readFileSync(activePath);
  const repairBeforeWrongRecover = readFileSync(pendingRepairPath);
  const collectionPresentBeforeWrongRecover = existsSync(join(fixture.skillsRoot, 'better-skills'));
  assert.throws(
    () => recoverManagedOperation({
      home: fixture.home, operationId: second.operation_id, confirmation: second.operation_id,
    }),
    /pending .*rerun collection repair/u,
  );
  assert.deepEqual(readFileSync(activePath), activeBeforeWrongRecover);
  assert.deepEqual(readFileSync(pendingRepairPath), repairBeforeWrongRecover);
  assert.equal(existsSync(join(fixture.skillsRoot, 'better-skills')), collectionPresentBeforeWrongRecover);
  const resumed = repairManagedCollection({
    collectionId: 'better-skills', home: fixture.home, confirmation: second.operation_id,
  });
  assert.equal(resumed.status, 'FILESYSTEM_READY');
  assert.equal(JSON.parse(readFileSync(activePath, 'utf8')).operation_id, second.operation_id);
  assert.match(readFileSync(deployedSkill, 'utf8'), /Successor generation content/u);
  assert.doesNotMatch(readFileSync(deployedSkill, 'utf8'), /Successor drift/u);
});

test('status detects scoped receipt drift, competing installs, and orphaned control records', (t) => {
  const { fixture, plan } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  const receiptPath = join(fixture.home, '.agents/.skill-lock.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  receipt.skills.unrelated.updatedAt = '2026-07-20T01:00:00.000Z';
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'FILESYSTEM_READY');
  receipt.skills['bs-prdefine'].updatedAt = '2026-07-20T02:00:00.000Z';
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).issues.includes('SCOPED_RECEIPT_DRIFT'), true);
  receipt.skills['bs-prdefine'].updatedAt = '2026-07-13T00:00:00.000Z';
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  mkdirSync(join(fixture.skillsRoot, 'visual-design'));
  writeFileSync(join(fixture.skillsRoot, 'visual-design/SKILL.md'), 'conflict\n');
  const collisionStatus = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(collisionStatus.status, 'FILESYSTEM_READY');
  assert.equal(collisionStatus.name_collisions.some(({ name, disposition }) => name === 'visual-design' && disposition === 'preserve'), true);
  rmSync(join(fixture.skillsRoot, 'visual-design'), { recursive: true });
  rmSync(join(fixture.home, '.agents/skill-control/collections/better-skills'), { recursive: true });
  const orphaned = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(orphaned.status, 'DRIFTED');
  assert.equal(orphaned.issues.includes('ORPHANED_CONTROL'), true);
});

test('status reports same-name flat entries as preserved collisions without claiming ownership', (t) => {
  const { fixture, plan } = planned(t);
  applyManagedPlan(plan, plan.plan_hash);
  symlinkSync('../../.agents/skills/visual-design', join(fixture.agentRoots[0], 'visual-design'));
  const newRoot = join(fixture.home, '.newagent/skills');
  mkdirSync(newRoot, { recursive: true });
  symlinkSync('../../.agents/skills/bs-prdefine', join(newRoot, 'bs-prdefine'));
  const status = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
  assert.equal(status.status, 'FILESYSTEM_READY');
  assert.equal(status.name_collisions.some(({ agent, name, disposition }) => agent === 'claude' && name === 'visual-design' && disposition === 'preserve'), true);
  assert.equal(status.name_collisions.some(({ agent, name, disposition }) => agent === 'newagent' && name === 'bs-prdefine' && disposition === 'preserve'), true);
  assert.equal(status.name_collision_status, 'ATTENTION_REQUIRED');
  assert.equal(status.management_attention.some(({ code }) => code === 'PRESERVED_COLLISION_SET_CHANGED'), true);
  assert.equal(status.management_attention.some(({ code }) => code === 'BROKEN_PRESERVED_SYMLINK'), true);
  assert.equal(status.management_attention.some(({ code }) => code === 'STALE_SAME_REPOSITORY_PROJECTION'), true);
});

test('status reports only versions declared by immutable upstream artifacts', (t) => {
  for (const [collectionId, expected] of [['loopos', '0.2.1'], ['langcraft', null]]) {
    const root = makeManagedRoot();
    t.after(() => removeManagedRoot(root));
    const sourceRoot = makeManagedSource(root, collectionId);
    const fixture = makeManagedHome(root, collectionId);
    const plan = compileManagedPlan({ collectionId, home: fixture.home, sourceRoot, revision: managedRevision(sourceRoot) });
    applyManagedPlan(plan, plan.plan_hash);
    const release = statusManagedCollection({ collectionId, home: fixture.home }).source.upstream_release;
    if (expected === null) {
      assert.deepEqual(release, { status: 'not_declared', value: null, source_path: null, source_digest: null, extraction: null });
    } else {
      assert.equal(release.status, 'declared');
      assert.equal(release.value, expected);
      assert.equal(release.source_path, 'pyproject.toml');
      assert.equal(release.extraction, 'pep621_project_version');
    }
  }
});

test('global mutation lock contention leaves no phantom operation', (t) => {
  const { fixture, plan } = planned(t);
  const lockPath = join(fixture.home, '.agents/skill-control/collection-mutation.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '{"foreign":true}\n');
  assert.throws(() => applyManagedPlan(plan, plan.plan_hash), /lock is unavailable/u);
  const operationId = `better-skills-${plan.plan_hash.slice(7, 19)}`;
  assert.equal(existsSync(join(fixture.home, `.agents/skill-control/collections/better-skills/operations/${operationId}`)), false);
  assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'UNMANAGED');
});

test('managed controller audits the exact released lock and rejects symlinked operation views', (t) => {
  const { fixture, plan } = planned(t);
  const applied = applyManagedPlan(plan, plan.plan_hash);
  const lockPath = join(fixture.home, '.agents/skill-control/collection-mutation.lock');
  assert.equal(existsSync(lockPath), false);
  const auditRoot = join(fixture.home, '.agents/skill-control/lock-audit');
  const releases = readdirSync(auditRoot).filter((name) => name.endsWith('.released.json'));
  assert.equal(releases.length, 1);
  assert.equal(lstatSync(join(auditRoot, releases[0])).mode & 0o077, 0);

  const operationRoot = join(fixture.home, `.agents/skill-control/collections/better-skills/operations/${applied.operation_id}`);
  const operationPath = join(operationRoot, 'operation.json');
  renameSync(operationPath, join(operationRoot, 'operation.real.json'));
  symlinkSync('operation.real.json', operationPath);
  assert.throws(
    () => statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }),
    (error) => error.code === 'invalid_operation' && error.status === 'recovery_required',
  );

  unlinkSync(operationPath);
  renameSync(join(operationRoot, 'operation.real.json'), operationPath);
  const replacement = JSON.parse(readFileSync(operationPath, 'utf8'));
  replacement.plan_hash = `sha256:${'0'.repeat(64)}`;
  const replacementPath = join(operationRoot, 'operation.replacement.json');
  writeFileSync(replacementPath, `${JSON.stringify(replacement, null, 2)}\n`, { mode: 0o600 });
  renameSync(replacementPath, operationPath);
  assert.throws(
    () => statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }),
    (error) => error.code === 'invalid_operation',
  );
});

for (const phase of MANAGED_APPLY_FAULT_PHASES) {
  test(`fault ${phase} restores every active member and legacy projection`, (t) => {
    const { fixture, plan } = planned(t);
    assert.throws(() => applyManagedPlan(plan, plan.plan_hash, { faultPhase: phase }), /injected fault/u);
    for (const member of fixture.activeMembers) assert.equal(existsSync(join(fixture.skillsRoot, member.name, 'SKILL.md')), true, member.name);
    for (const root of fixture.agentRoots) {
      for (const member of fixture.activeMembers) {
        assert.equal(lstatSync(join(root, member.name)).isSymbolicLink(), true, `${root}/${member.name}`);
        assert.equal(readlinkSync(join(root, member.name)), `../../.agents/skills/${member.name}`);
      }
      for (const alias of fixture.aliases) {
        assert.equal(lstatSync(join(root, alias)).isSymbolicLink(), true, `${root}/${alias}`);
        assert.equal(readlinkSync(join(root, alias)), `../../.agents/skills/${alias}`);
      }
    }
    assert.equal(existsSync(join(fixture.home, '.agents/skill-control/collections/better-skills/active.json')), false);
    assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'UNMANAGED');
  });
}

for (const phase of MANAGED_APPLY_FAULT_PHASES) {
  test(`SIGKILL ${phase} is discoverable and exactly recoverable`, (t) => {
    const { fixture, plan, root } = planned(t);
    const planPath = join(root, `${phase}.json`);
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
    const launcher = fileURLToPath(new URL('../bin/skills-refiner', import.meta.url));
    const killed = spawnSync(launcher, ['collection', 'apply', '--plan', planPath, '--confirm', plan.plan_hash, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: fixture.home, SKILLS_REFINER_NODE_BIN: process.execPath,
        SKILLS_REFINER_TEST_ALLOW_FAULTS: '1', SKILLS_REFINER_TEST_KILL_PHASE: phase,
      },
    });
    assert.equal(killed.signal, 'SIGKILL');
    const operationId = `better-skills-${plan.plan_hash.slice(7, 19)}`;
    const pending = statusManagedCollection({ collectionId: 'better-skills', home: fixture.home });
    assert.equal(pending.status, 'RECOVERY_REQUIRED', pending.issues.join(', '));
    const recovered = recoverManagedOperation({ home: fixture.home, operationId, confirmation: operationId });
    assert.equal(recovered.status, 'RESTORED_PRESTATE');
    if (phase === 'after_prepared') {
      assert.equal(recoverManagedOperation({ home: fixture.home, operationId, confirmation: operationId }).status, 'RESTORED_PRESTATE');
    }
    assert.equal(statusManagedCollection({ collectionId: 'better-skills', home: fixture.home }).status, 'UNMANAGED');
    for (const member of fixture.activeMembers) assert.equal(existsSync(join(fixture.skillsRoot, member.name, 'SKILL.md')), true);
    for (const rootPath of fixture.agentRoots) {
      for (const member of fixture.activeMembers) assert.equal(readlinkSync(join(rootPath, member.name)), `../../.agents/skills/${member.name}`);
    }
  });
}

test('a conflicting non-symlink projection fails plan compilation', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const fixture = makeManagedHome(root, 'better-skills');
  const path = join(fixture.home, '.codex/skills/bs-prdefine');
  mkdirSync(path, { recursive: true });
  assert.throws(() => compileManagedPlan({ collectionId: 'better-skills', home: fixture.home, sourceRoot: source, revision: managedRevision(source) }), /not a symlink/u);
});

test('broken and byte-identical unqualified active projections fail planning', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const fixture = makeManagedHome(root, 'better-skills');
  const broken = join(fixture.home, '.claude/skills/bs-prdefine');
  unlinkSync(broken);
  symlinkSync('../../.agents/skills/no-such', broken);
  assert.throws(() => compileManagedPlan({ collectionId: 'better-skills', home: fixture.home, sourceRoot: source, revision: managedRevision(source) }), /qualified exact upstream member/u);
  unlinkSync(broken);
  symlinkSync('../../.agents/skills/bs-prdefine', broken);
  const alternate = join(root, 'alternate-bs-prose-master');
  cpSync(join(fixture.skillsRoot, 'bs-prose-master'), alternate, { recursive: true });
  const divergent = join(fixture.home, '.factory/skills/bs-prose-master');
  unlinkSync(divergent);
  symlinkSync(alternate, divergent);
  assert.throws(() => compileManagedPlan({ collectionId: 'better-skills', home: fixture.home, sourceRoot: source, revision: managedRevision(source) }), /qualified exact upstream member/u);
});

test('source inspection rejects references not closed by declared packaging resources', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  const skillPath = join(source, 'skills/bs-prdefine/SKILL.md');
  writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\n[Missing](references/not-declared.md)\n`);
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'broken reference'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  assert.throws(() => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }), /packaged reference/u);
});

test('source inspection closes references originating from shared resources', (t) => {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const source = makeManagedSource(root, 'better-skills');
  rmSync(join(source, 'tools/check-patterns.sh'));
  const committed = spawnSync('/usr/bin/git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'remove shared dependency'], { encoding: 'utf8' });
  assert.equal(committed.status, 0, committed.stderr);
  attestManagedRevision(source);
  assert.throws(() => inspectManagedSource({ collectionId: 'better-skills', sourceRoot: source, revision: managedRevision(source) }), /reference input/u);
});

test('retirement requires host policy, private deployment binding and absent projections', (t) => {
  const { source, fixture: { home, skillsRoot, agentRoots }, plan } = planned(t, 'loopos');
  const collectionId = 'loopos';
  const status = () => statusManagedCollection({ home, collectionId });
  const { operation_id: id } = applyManagedPlan(plan, plan.plan_hash);
  const policy = JSON.parse(readFileSync(new URL('../references/runtime-policy.json', import.meta.url)));
  delete policy.collections.loopos;
  policy.retired_collections = [collectionId];
  const path = join(skillsRoot, 'skill-hygiene/references/runtime-policy.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(policy), { mode: 0o600 });
  const hash = 'sha256:' + createHash('sha256').update(readFileSync(path)).digest('hex');
  const active = join(home, '.agents/skill-control/runtime-profile-active.json');
  const bind = (digest) => writeFileSync(active, JSON.stringify({
    schema_version: 'skills-refiner.runtime-profile.active.v1', profile_id: 'default',
    operation_id: 'runtime-profile-111111111111', policy_digest: digest,
    plan_hash: hash, deployment_digest: hash, managed_block_digest: hash, activated_at: plan.created_at,
  }), { mode: 0o600 });
  assert.equal(status().status, 'DRIFTED');
  bind(hash);
  assert.ok(status().issues.includes('RETIREMENT_EXPOSURE_CONFLICT'));
  unlinkSync(path);
  for (const root of agentRoots) unlinkSync(join(root, 'loopos'));
  rmSync(plan.target.collection_root, { recursive: true });
  assert.equal(status().status, 'DRIFTED');
  writeFileSync(path, JSON.stringify(policy), { mode: 0o600 });
  bind('sha256:' + '0'.repeat(64));
  assert.ok(status().issues.includes('RETIREMENT_POLICY_UNCONFIRMED'));
  const input = { home, collectionId, operationId: id, confirmation: id };
  for (const action of [
    () => compileManagedPlan({ home, collectionId, sourceRoot: source, revision: managedRevision(source) }),
    () => applyManagedPlan(plan, plan.plan_hash), () => repairManagedCollection(input),
    () => recoverManagedOperation(input), () => undoManagedOperation(input),
  ]) assert.throws(action, { code: 'collection_retired' });
  bind(hash);
  assert.equal(status().status, 'RETIRED');
  assert.equal(status().operation_id, id);
  assert.equal(status().runtime_status, 'UNVERIFIED');
  const alias = join(home, '.pi/agent/skills/alias');
  mkdirSync(dirname(alias), { recursive: true });
  symlinkSync(join(skillsRoot, 'loopos/loopos-goal'), alias);
  assert.equal(status().status, 'DRIFTED');
  unlinkSync(alias);
  const receipt = JSON.parse(readFileSync(plan.receipt.path));
  delete receipt.skills.loopos;
  writeFileSync(plan.receipt.path, JSON.stringify(receipt));
  assert.ok(status().issues.includes('SCOPED_RECEIPT_DRIFT'));
});

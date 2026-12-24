import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { applyManagedPlan, compileManagedPlan, statusManagedCollection } from '../lib/managed-collection.mjs';
import { rehearseRoutes } from '../lib/route-rehearsal.mjs';
import { attestManagedRevision, makeManagedRoot, makeManagedSource, makeManagedHome, managedRevision, removeManagedRoot } from './managed-collection-fixtures.mjs';

const name = 'bs-goal-loop';
const flat = '.agents/skills/' + name;
const direct = '.claude/skills/' + name;
const extra = '.gemini/skills/' + name;
const target = '.agents/skills/better-skills/' + name;

function setup(t) {
  const root = makeManagedRoot();
  t.after(() => removeManagedRoot(root));
  const collectionId = 'better-skills';
  const { home } = makeManagedHome(root, collectionId);
  const sourceRoot = makeManagedSource(root, collectionId);
  const plan = compileManagedPlan({ collectionId, home, sourceRoot, revision: managedRevision(sourceRoot) });
  applyManagedPlan(plan, plan.plan_hash);
  mkdirSync(join(home, flat));
  mkdirSync(join(home, '.gemini/skills'), { recursive: true });
  writeFileSync(join(home, flat, 'SKILL.md'), 'operator text');
  writeFileSync(join(home, flat, 'local.sh'), 'local only', { mode: 0o700 });
  symlinkSync('../../' + flat, join(home, direct));
  writeFileSync(join(sourceRoot, 'skills', name, 'SKILL.md'), 'candidate text', { flag: 'a' });
  execFileSync('/usr/bin/git', ['-C', sourceRoot, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', 'commit', '-qam', 'Unpublished successor']);
  return { home, sourceRoot, output: join(root, 'archive') };
}

function restored(home) {
  assert.equal(readFileSync(join(home, flat, 'SKILL.md'), 'utf8'), 'operator text');
  assert.equal(realpathSync(join(home, direct)), join(home, flat));
  assert.equal(readlinkSync(join(home, direct)), '../../' + flat);
  assert.equal(lstatSync(join(home, extra), { throwIfNoEntry: false }), undefined);
}

function routed(t) {
  const args = setup(t);
  const { home, sourceRoot, output } = args;
  const archive = rehearseRoutes(args);
  const opts = { collectionId: 'better-skills', home, sourceRoot, revision: managedRevision(sourceRoot),
    routeManifest: join(output, 'manifest.json') };
  attestManagedRevision(sourceRoot);
  const plan = compileManagedPlan(opts);
  const id = 'better-skills-' + plan.plan_hash.slice(7, 19);
  const planPath = output + '.json';
  writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
  return { ...opts, plan, id, planPath, archive, op: join(plan.control.root, 'operations', id, 'operation.json'),
    lock: join(home, '.agents/skill-control/collection-mutation.lock') };
}

const launcher = fileURLToPath(new URL('../bin/skills-refiner', import.meta.url));
function cli(f, action, phase, blocked = false) {
  const args = action === 'apply' ? ['--plan', f.planPath, '--confirm', f.plan.plan_hash] : [f.id, '--confirm', f.id];
  const r = spawnSync(launcher, ['collection', action, ...args, '--json'], {
    env: { ...process.env, HOME: f.home, SKILLS_REFINER_NODE_BIN: process.execPath,
      SKILLS_REFINER_TEST_ALLOW_FAULTS: '1', SKILLS_REFINER_TEST_KILL_PHASE: phase ?? '' },
    encoding: 'utf8', timeout: 60000,
  });
  const detail = [action, phase, r.error, r.stdout.slice(-600), r.stderr.slice(-300)].join(' ');
  if (phase) return assert.equal(r.signal, 'SIGKILL', detail);
  if (blocked) return assert.ok(r.status > 0, detail);
  assert.equal(r.status, 0, detail);
  return JSON.parse(r.stdout);
}

function baseline(f) {
  restored(f.home);
  assert.equal(lstatSync(join(f.home, flat, 'local.sh')).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(f.home, flat, 'local.sh'), 'utf8'), 'local only');
  assert.equal(existsSync(f.lock), false);
  const status = statusManagedCollection(f);
  assert.equal(status.status, 'FILESYSTEM_READY', status.issues.join(','));
  assert.equal(status.operation_id, f.archive.report.operation_id);
}

test('joint publication keeps the original directories and restores the exact predecessor', (t) => {
  const f = routed(t);
  const catalog = join(f.home, '.agents/skill-control/catalog.json');
  const before = JSON.parse(readFileSync(catalog));
  assert.equal(cli(f, 'apply').status, 'FILESYSTEM_READY');
  assert.equal(statusManagedCollection(f).operation_id, f.id);
  const log = JSON.parse(readFileSync(f.op)).route_log;
  assert.equal(log.ids.length, log.cursor);
  for (const key of [direct, extra]) assert.equal(realpathSync(join(f.home, key)), join(f.home, target));
  assert.equal(existsSync(join(f.home, flat)), false);
  const backup = join(f.plan.control.recovery_root, 'operations', f.id, 'pre-state/routes', name, 'local.sh');
  chmodSync(backup, 0o500);
  assert.equal(statusManagedCollection(f).status, 'DRIFTED');
  cli(f, 'undo', null, true);
  chmodSync(backup, 0o700);
  assert.equal(cli(f, 'undo').status, 'RESTORED');
  assert.deepEqual(JSON.parse(readFileSync(catalog)), before);
  cli(f, 'recover');
  baseline(f);
});

for (const phase of ['after_route_lock', 'before_route_artifact', 'after_prepared', 'apply_move_4', 'apply_control_2']) {
  test('recover from SIGKILL at ' + phase, (t) => {
    const f = routed(t);
    cli(f, 'apply', phase);
    assert.equal(statusManagedCollection(f).status, 'RECOVERY_REQUIRED');
    if (phase === 'after_route_lock') {
      const bytes = readFileSync(f.lock);
      writeFileSync(f.lock, '{');
      assert.equal(statusManagedCollection(f).issues[0], 'UNREADABLE_MUTATION_LOCK');
      cli(f, 'recover', null, true);
      assert.equal(readFileSync(f.lock, 'utf8'), '{');
      writeFileSync(f.lock, bytes);
    }
    if (phase === 'apply_control_2') {
      cli(f, 'recover', 'rollback_move_4');
      cli(f, 'recover', 'rollback_control_2');
    }
    cli(f, 'recover');
    cli(f, 'recover');
    baseline(f);
  });
}

test('commit survives a dead owner and interrupted undo resumes backwards', (t) => {
  const f = routed(t);
  cli(f, 'apply', 'after_route_commit');
  cli(f, 'recover');
  assert.equal(statusManagedCollection(f).operation_id, f.id);
  cli(f, 'undo', 'undo_move_5');
  cli(f, 'recover', 'undo_control_2');
  cli(f, 'recover');
  baseline(f);
});

test('a live owner, damaged log or external edit prevents replay', (t) => {
  const f = routed(t);
  cli(f, 'apply', 'apply_move_4');
  const owner = JSON.parse(readFileSync(f.lock));
  const log = JSON.parse(readFileSync(f.op));
  writeFileSync(f.lock, JSON.stringify({ ...owner, pid: process.pid }));
  cli(f, 'recover', null, true);
  assert.equal(JSON.parse(readFileSync(f.lock)).pid, process.pid);
  writeFileSync(f.lock, JSON.stringify(owner));
  writeFileSync(f.op, JSON.stringify({ ...log, route_log: { ...log.route_log, cursor: 0 } }));
  cli(f, 'recover', null, true);
  writeFileSync(f.op, JSON.stringify(log));
  writeFileSync(join(f.home, flat), 'new local edit');
  cli(f, 'recover', null, true);
  assert.equal(readFileSync(join(f.home, flat), 'utf8'), 'new local edit');
  unlinkSync(join(f.home, flat));
  cli(f, 'recover');
  baseline(f);
});

test('default upgrade remains blocked and a changed independent copy invalidates the plan', (t) => {
  const f = routed(t);
  assert.throws(() => compileManagedPlan({ ...f, routeManifest: undefined }));
  writeFileSync(join(f.home, flat, 'local.sh'), 'edit');
  assert.throws(() => compileManagedPlan(f));
  assert.throws(() => applyManagedPlan(f.plan, f.plan.plan_hash));
  assert.equal(readFileSync(join(f.home, flat, 'local.sh'), 'utf8'), 'edit');
  restored(f.home);
});

test('competing recoveries cannot take over a locked compare-and-replace window', (t) => {
  const f = routed(t);
  cli(f, 'apply', 'apply_move_2');
  const before = readFileSync(f.lock);
  const log = readFileSync(f.op);
  const output = execFileSync('python3', ['-IB', '-c', `
import fcntl, os, subprocess, sys
fd = os.open(os.path.dirname(sys.argv[1]), os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
r = subprocess.run(sys.argv[2:], capture_output=True, timeout=30)
assert r.returncode > 0, r.stdout
print(r.stdout.decode())
`, f.lock, launcher, 'collection', 'recover', f.id, '--confirm', f.id, '--json'], {
    env: { ...process.env, HOME: f.home, SKILLS_REFINER_NODE_BIN: process.execPath }, encoding: 'utf8',
  });
  assert.equal(JSON.parse(output).error_code, 'mutation_lock_unavailable');
  assert.deepEqual(readFileSync(f.lock), before);
  assert.deepEqual(readFileSync(f.op), log);
  cli(f, 'recover');
  baseline(f);
});

test('unexpected catalog entries and changes to the archive are never overwritten', (t) => {
  const f = routed(t);
  const archive = join(f.routeManifest, '..', 'originals', name, 'local.sh');
  writeFileSync(archive, 'altered');
  assert.throws(() => compileManagedPlan(f), /archive differs/u);
  writeFileSync(archive, 'local only');
  cli(f, 'apply', 'apply_control_2');
  const view = join(f.home, '.agents/skill-control/catalog.json');
  const bytes = readFileSync(view);
  const catalog = JSON.parse(bytes);
  catalog.collections.other = { custom: true };
  writeFileSync(view, JSON.stringify(catalog));
  const log = readFileSync(f.op);
  cli(f, 'recover', null, true);
  assert.deepEqual(readFileSync(f.op), log);
  assert.deepEqual(JSON.parse(readFileSync(view)), catalog);
  writeFileSync(view, bytes);
  cli(f, 'recover');
  baseline(f);
});

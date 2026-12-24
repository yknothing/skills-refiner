import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { applyManagedPlan, compileManagedPlan, statusManagedCollection } from '../lib/managed-collection.mjs';
import { rehearseRoutes } from '../lib/route-rehearsal.mjs';
import { makeManagedRoot, makeManagedSource, makeManagedHome, managedRevision, removeManagedRoot } from './managed-collection-fixtures.mjs';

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

test('archive original files and link text, exercise a local successor and retain the live generation', (t) => {
  const args = setup(t);
  const status = () => statusManagedCollection({ home: args.home, collectionId: 'better-skills' });
  const old = status();
  const receipt = rehearseRoutes(args, (phase, home) => {
    assert.notEqual(home, args.home);
    if (phase === 'switched') {
      assert.ok(!existsSync(join(home, flat)));
      for (const link of [direct, extra]) {
        assert.equal(realpathSync(join(home, link)), join(home, target));
        assert.match(readFileSync(join(home, link, 'SKILL.md'), 'utf8'), /candidate text/u);
      }
    } else if (phase !== 'move') restored(home);
  });
  assert.deepEqual(receipt.phases, { moves: 6, before: 3, switched: 0, restored: 3 });
  assert.equal(existsSync(join(args.output, '.agents')), false);
  const archived = join(args.output, 'originals', name, 'local.sh');
  assert.equal(lstatSync(archived).mode & 0o777, 0o700);
  assert.equal(readFileSync(archived, 'utf8'), 'local only');
  assert.equal(receipt.differences.find((r) => r.file === 'local.sh').candidate, null);
  assert.equal(receipt.entries.find((r) => r.key === direct).link, '../../' + flat);
  assert.deepEqual(JSON.parse(readFileSync(join(args.output, 'manifest.json'))), receipt);
  assert.equal(receipt.report.remote_tracked, false);
  assert.equal(status().operation_id, old.operation_id);
  restored(args.home);
  assert.throws(() => rehearseRoutes(args), { code: 'route_rehearsal_blocked' });
  assert.throws(() => rehearseRoutes({ ...args, output: join(args.home, 'bad') }), /outside HOME/u);
});

test('every interrupted move restores all original paths without a success receipt', (t) => {
  const args = setup(t);
  for (let cut = 1; cut <= 6; cut++) {
    let checked = false;
    const output = args.output + cut;
    assert.throws(() => rehearseRoutes({ ...args, output }, (phase, home, step) => {
      if (phase === 'move' && step === cut) throw new Error('interrupt');
      if (phase === 'restored') { restored(home); checked = true; }
    }), /interrupt/u);
    assert.ok(checked);
    assert.ok(!existsSync(join(output, 'manifest.json')));
    restored(args.home);
  }
});

test('reject occupied destinations, edited archives, replaced links and a changing live source', (t) => {
  const args = setup(t);
  for (const [i, inject] of [
    (dir) => mkdirSync(join(dir, flat)),
    (dir) => writeFileSync(join(dir, 'saved/0/SKILL.md'), 'new bytes'),
    (dir) => { unlinkSync(join(dir, extra)); symlinkSync(join(dir, 'other'), join(dir, extra)); },
    () => writeFileSync(join(args.home, flat, 'additional.md'), 'concurrent local edit'),
    () => writeFileSync(join(args.output + '4', 'originals', name, 'local.sh'), 'tamper now'),
  ].entries()) {
    const output = args.output + i;
    assert.throws(() => rehearseRoutes({ ...args, output }, (phase, dir) => {
      if (phase === 'switched') inject(dir);
    }), [/rollback conflict/u, /rollback conflict/u, /rollback conflict/u,
      /live routes changed/u, /archive changed/u][i]);
    assert.ok(!existsSync(join(output, 'manifest.json')));
    restored(args.home);
  }
  assert.equal(readFileSync(join(args.home, flat, 'additional.md'), 'utf8'), 'concurrent local edit');
});

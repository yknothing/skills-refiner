// Session paths are hashed hints. Only the validated plan selects local files.
import { join } from 'node:path';
import { computeTreeDigest } from '../../skill-hygiene/lib/collection-tree.mjs';
import { sha256 } from '../../skill-hygiene/lib/runtime-evidence.mjs';

const hash = (v) => sha256(v).slice(7);

export function memberLookup(home, plans, read) {
  const cache = new Map();
  return (v, name) => {
    const plan = plans.get(v.operation);
    const member = plan.source.members.find((m) => m.name === name);
    const path = join(home, '.agents', 'skill-control', 'collections', v.collection,
      'artifacts', v.artifact.slice(7), 'repo', member.source_path ?? member.relative_path);
    const paths = [join(home, '.agents', 'skills', v.collection, name, 'SKILL.md')];
    const factory = join(home, '.factory', 'skills');
    if (plan.agent_roots.some((r) => r.agent === 'factory' && r.root === factory)) {
      const exposure = plan.target.exposure;
      if (exposure?.type === 'collection') paths.push(join(factory, exposure.name, name, 'SKILL.md'));
      else if (name === (exposure?.name ?? 'pc-prodcraft')) paths.push(join(factory, name, 'SKILL.md'));
    }
    const key = path + ':' + member.tree_digest;
    if (!cache.has(key)) {
      let body = null;
      try {
        const actual = computeTreeDigest(path, (code) => { throw new Error(code); }, {
          readBytes(file) {
            const bytes = read(file);
            if (file === join(path, 'SKILL.md')) {
              const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
              const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]+)$/u.exec(text);
              if (match?.[1].trim()) body = hash(match[1].trim());
            }
            return bytes;
          },
        });
        if (actual !== member.tree_digest) body = null; // Includes relocated resources.
      } catch { body = null; }
      cache.set(key, body);
    }
    return { paths: paths.map(hash), body: cache.get(key) };
  };
}

// A matching instruction body corroborates a window. It cannot identify other
// files in the package or exclude an unrecorded local edit between activations.
export function adoption(call, versions, lookup) {
  if (call.usage !== 'invoked') return { status: 'not_successful' };
  if (!call.activation || !lookup) return { status: 'missing_identity' };
  const start = Date.parse(call.at);
  const end = Date.parse(call.completed);
  const eligible = versions.filter((v) => v.state === 'COMMITTED' && v.activatedAt && v.committedAt
    && v.members.includes(call.name) && v.collection !== 'loopos');
  if (!eligible.length) return { status: 'no_member' };
  const inWindow = eligible.filter((v) => Date.parse(v.committedAt) < start && end >= start
    && !versions.some((next) => next.collection === v.collection && next.operation !== v.operation
      && next.createdAt >= v.createdAt && Date.parse(next.createdAt) <= end));
  if (!inWindow.length) return { status: 'outside_window' };
  const routes = inWindow.filter((v) => lookup(v, call.name).paths.includes(call.activation.path_sha256));
  if (routes.length !== 1) return { status: routes.length ? 'ambiguous' : 'other_path' };
  const v = routes[0];
  const expected = lookup(v, call.name).body;
  if (!expected) return { status: 'artifact_unverified' };
  if (expected !== call.activation.body_sha256) return { status: 'different_body' };
  const shared = eligible.some((other) => other.revision !== v.revision
    && lookup(other, call.name).body === expected);
  return { status: 'body_match', collection: v.collection, revision: v.revision,
    operation: v.operation, shared };
}

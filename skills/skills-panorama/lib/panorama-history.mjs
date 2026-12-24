// A historical association is not a current status or permission to change a deployment.
import { adoption } from './panorama-adoption.mjs';
import { join } from 'node:path';
import { runtimeDeploymentDigest } from '../../skill-hygiene/lib/runtime-profile.mjs';

const adapters = ['codex', 'claude', 'cursor'];
const except = (a, b) => [...a].filter((name) => !b.has(name)).sort();
const ordered = (a, b) => a.observed_at.localeCompare(b.observed_at) || a.evidence_id.localeCompare(b.evidence_id);
const parsed = (e) => e.observations.catalog.probe_outcome === 'pass'
  && e.probe_result.decoding.outcome === 'parsed';

function bind(plan, e, releases) {
  const issues = [];
  const dep = e.deployment_binding;
  const artifacts = e.artifact_binding.collections;
  if (dep.profile_id !== plan.profile_id || dep.policy_path !== plan.policy_path
      || dep.policy_digest !== plan.policy_digest) issues.push('policy_mismatch');
  if (runtimeDeploymentDigest(plan.profile_id, plan.policy_digest, artifacts,
    plan.codex.managed_block_digest, plan.claude.links) !== plan.deployment_digest) issues.push('deployment_mismatch');
  const members = new Map();
  for (const a of artifacts) {
    const release = releases.get(a.operation_id);
    if (!release || release.state !== 'COMMITTED' || release.collection !== a.collection_id
        || release.revision !== a.resolved_revision || release.artifact !== a.artifact_digest
        || release.committedAt > plan.generated_at) {
      issues.push('unconfirmed_collection');
      continue;
    }
    for (const name of release.members) {
      if (members.has(name)) issues.push('ambiguous_member');
      members.set(name, join(plan.home, '.agents', 'skills', release.collection, name, 'SKILL.md'));
    }
  }
  const agent = e.probe.adapter_id;
  const catalog = e.observations.catalog;
  let expected;
  if (agent === 'codex') {
    if (dep.runtime_config_digest !== plan.codex.config_target_digest) issues.push('configuration_changed');
    if (dep.root_inventory_digest !== plan.bindings.codex_root_inventory_digest) issues.push('roots_changed');
    const disabled = new Set(plan.codex.disabled_paths);
    const paths = new Set(members.values());
    if (except(disabled, paths).length) issues.push('unresolved_exclusions');
    expected = [...members.keys()].filter((n) => !disabled.has(members.get(n)));
  } else if (agent === 'claude') {
    expected = plan.claude.links.map((link) => link.name);
    if (plan.claude.links.some((link) => members.get(link.name) !== join(link.target_directory, 'SKILL.md'))) {
      issues.push('projection_mismatch');
    }
    // A pre-apply inventory cannot be the postcondition of a planned link creation.
    if (!plan.claude.links.some((link) => link.before === 'missing')
        && dep.root_inventory_digest !== plan.bindings.claude_root_inventory_digest) issues.push('roots_changed');
  } else {
    // Cursor is observe-only. Its expected set comes from the saved probe policy.
    expected = catalog.expected_names;
  }
  if (expected.some((n) => !members.has(n))) issues.push('unknown_expected_member');
  const wanted = new Set(expected);
  if (except(wanted, new Set(catalog.expected_names)).length || except(catalog.expected_names, wanted).length) {
    issues.push('expectations_disagree');
  }
  return { issues: [...new Set(issues)], members, wanted };
}

function attempt(plan, e, releases, prior) {
  const { issues, members, wanted } = bind(plan, e, releases);
  const c = e.observations.catalog;
  const execution = e.probe_result.execution;
  const usable = parsed(e);
  const domain = new Set([...members.keys(), ...c.managed_universe]);
  const observed = new Set(c.observed_names.filter((name) => domain.has(name)));
  const previous = prior && new Set(prior.observations.catalog.observed_names.filter((name) => domain.has(name)));
  const changes = usable && !issues.length && previous ? {
    evidence: prior.evidence_id, at: prior.observed_at, build: prior.probe.runtime_build,
    appeared: except(observed, previous), noLongerSeen: except(previous, observed),
  } : null;
  const missing = usable && !issues.length ? except(wanted, observed) : null;
  const extra = usable && !issues.length ? except(observed, wanted) : null;
  const paths = new Set(c.observed_managed_entities.filter((item) => item.match_status === 'matched'
    && item.canonical_path === members.get(item.name)).map((item) => item.name));
  const wrongPath = usable && !issues.length && c.identity_capability === 'canonical_path'
    ? except(wanted, paths) : null;
  let status = 'name_only';
  if (!usable) status = 'blocked';
  else if (issues.length) status = 'unbound';
  else if (missing.length || extra.length || wrongPath?.length || c.policy_conformance !== 'pass'
    || c.identity_conformance === 'fail' || c.ambiguous_expected_names.length) status = 'review';
  else if (wrongPath) status = 'path_match';
  return {
    at: e.observed_at, evidence: e.evidence_id, cwd: e.probe.cwd, session: e.probe.session_kind,
    build: e.probe.runtime_build, execution: execution.outcome, failure: execution.failure_class,
    decode: e.probe_result.decoding.outcome, decodeError: e.probe_result.decoding.error_code ?? null,
    body: 'unverified', usage: 'unverified', status, issues, identity: c.identity_capability,
    exitCode: execution.exit_code ?? null, rawCount: c.observed_count ?? null,
    rootComparison: e.probe.adapter_id === 'claude' && plan.claude.links.some((l) => l.before === 'missing')
      ? 'pre_apply_roots_only' : e.probe.adapter_id === 'cursor' ? 'observe_only' : 'checked',
    expected: issues.length ? null : [...wanted].sort(), observed: usable ? [...observed].sort() : null,
    missing, extra, wrongPath, changes, retired: e.deployment_binding.retired_collections ?? [],
    versions: e.artifact_binding.collections.map((a) => ({
      collection: a.collection_id, operation: a.operation_id, revision: a.resolved_revision,
      artifact: a.artifact_digest, index: a.index_digest,
      plannedRevision: releases.get(a.operation_id)?.revision ?? null,
      activatedAt: releases.get(a.operation_id)?.activatedAt ?? null,
      committedAt: releases.get(a.operation_id)?.committedAt ?? null,
    })),
  };
}

// Inputs have already passed controller validation. Windows end even at an
// uncommitted successor: conservatively stop attributing subsequent evidence.
export function buildHistory({ profiles, releases, evidence, lookup, archives = [], coverage = [], bodies = [], invocations = [], changes = [] }) {
  const orderedProfiles = [...profiles].sort((a, b) => a.plan.generated_at.localeCompare(b.plan.generated_at));
  const probes = evidence.filter((e) => e.schema_version.endsWith('.v2')).sort(ordered);
  const used = new Set();
  const operations = orderedProfiles.map(({ plan, operation, active }, index) => {
    const next = orderedProfiles[index + 1];
    const until = next?.active?.activated_at ?? next?.plan.generated_at ?? null;
    const activation = active?.activated_at ?? null;
    if (next?.active && activation && next.plan.control.active_before_operation_id !== plan.operation_id) {
      throw new Error('broken_profile_chain');
    }
    if (activation && until && activation >= until) throw new Error('ambiguous_profile_window');
    const hosts = adapters.map((agent) => {
      const history = probes.filter((e) => e.probe.adapter_id === agent);
      const attempts = [];
      for (const e of history) {
        if (!activation || e.observed_at <= operation.updated_at || (until && e.observed_at >= until)) continue;
        const prior = history.findLast((v) => v.observed_at < plan.generated_at && parsed(v)
          && v.probe.cwd === e.probe.cwd && v.probe.session_kind === e.probe.session_kind
          && v.deployment_binding.profile_id === plan.profile_id);
        attempts.push(attempt(plan, e, releases, prior));
        used.add(e.evidence_id);
      }
      return {
        agent, basis: { codex: 'enabled_members', claude: 'planned_links', cursor: 'observed_policy' }[agent],
        first: attempts[0]?.status ?? (activation ? 'missing' : 'inactive'),
        last: attempts.at(-1)?.status ?? (activation ? 'missing' : 'inactive'), attempts,
      };
    });
    return {
      operation: plan.operation_id, planHash: plan.plan_hash, profile: plan.profile_id,
      policy: plan.policy_digest, deployment: plan.deployment_digest, generatedAt: plan.generated_at,
      activation, committedAt: activation ? operation.updated_at : null, state: operation.state, until, hosts,
      plannedLinks: plan.claude.links.map((link) => link.name), disabledPaths: plan.codex.disabled_paths,
    };
  });
  const unassigned = evidence.filter((e) => !used.has(e.evidence_id)).map((e) => ({
    evidence: e.evidence_id, agent: e.probe.adapter_id, at: e.observed_at,
    reason: e.schema_version.endsWith('.v1') ? 'legacy' : 'outside_window',
  }));
  const versions = [...releases.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const calls = new Map();
  for (const item of invocations) {
    const old = calls.get(item.id);
    if (old && (item.name !== old.name || item.at !== old.at || old.host !== item.host || old.cwd !== item.cwd
        || (old.usage !== 'requested' && item.usage !== 'requested' && old.usage !== item.usage)
        || (old.activation && item.activation && (old.activation.body_sha256 !== item.activation.body_sha256
          || old.activation.path_sha256 !== item.activation.path_sha256))
        || (old.digest && item.digest && old.digest !== item.digest)
        || (old.completed && item.completed && (old.completed !== item.completed || old.usage !== item.usage)))) {
      throw new Error('contradictory_skill_events');
    }
    if (!old || old.usage === 'requested' || (item.completed && !old.activation)) calls.set(item.id, item);
  }
  const uniqueBodies = new Map();
  for (const body of bodies) {
    const id = body.id ?? JSON.stringify(body);
    const prior = uniqueBodies.get(id);
    if (prior && ['host', 'name', 'digest', 'method', 'cwd', 'at'].some((k) => prior[k] !== body[k])) {
      throw new Error('contradictory_read_events');
    }
    uniqueBodies.set(id, body);
  }
  return {
    schema: 'skills-refiner.discovery-history.v1', operations, versions, unassigned, archives, coverage,
    bodies: [...uniqueBodies.values()], invocations: [...calls.values()].map((call) => ({
      ...call, adoption: adoption(call, versions, lookup),
    })), changes,
  };
}

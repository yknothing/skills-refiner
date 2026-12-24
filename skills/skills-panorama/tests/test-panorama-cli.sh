#!/usr/bin/env bash
# test-panorama-cli.sh — 沙箱集成：编排真实 skill-scan，验证五类金样落盘。

set -o pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PANORAMA_BIN="$SCRIPT_DIR/bin/skill-panorama.sh"
HYGIENE_ROOT="$(cd "$SCRIPT_DIR/../skill-hygiene" && pwd)"
PASS=0
FAIL=0

RED='\033[0;31m'; GREEN='\033[0;32m'; NC='\033[0m'

NODE24="${SKILLS_REFINER_NODE_BIN:-}"
if [ -z "$NODE24" ]; then
  if [ -x "$HOME/.nvm/versions/node/v24.4.1/bin/node" ]; then
    NODE24="$HOME/.nvm/versions/node/v24.4.1/bin/node"
  else
    NODE24="$(command -v node)"
  fi
fi

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo -e "  ${GREEN}✓${NC} $label"
    PASS=$((PASS + 1))
  else
    echo -e "  ${RED}✗${NC} $label — expected: '$expected', got: '$actual'"
    FAIL=$((FAIL + 1))
  fi
}

assert_true() {
  local label="$1"
  shift
  if "$@"; then
    echo -e "  ${GREEN}✓${NC} $label"
    PASS=$((PASS + 1))
  else
    echo -e "  ${RED}✗${NC} $label"
    FAIL=$((FAIL + 1))
  fi
}

assert_json_variable() {
  local label="$1" variable_name="$2" javascript="$3"
  if printf '%s' "${!variable_name}" \
      | "$NODE24" -e "
        require('node:stream/consumers').json(process.stdin).then((d) => {
          ${javascript}
        }).catch((error) => { console.error(error.message); process.exitCode = 1; });
      "; then
    echo -e "  ${GREEN}✓${NC} $label"
    PASS=$((PASS + 1))
  else
    echo -e "  ${RED}✗${NC} $label"
    FAIL=$((FAIL + 1))
  fi
}

safe_delete_tree() {
  local target="$1" tmp_root="${TMPDIR:-/tmp}"
  tmp_root="${tmp_root%/}"
  [ -z "$target" ] || [ ! -d "$target" ] && return 0
  case "$target" in
    "$tmp_root"/*|/tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*)
      find "$target" -depth -mindepth 1 -delete 2>/dev/null || return 1
      rmdir "$target" 2>/dev/null || true
      ;;
    *)
      echo "[WARN] Refusing to clean unexpected sandbox path: $target" >&2
      return 1
      ;;
  esac
}

SANDBOX_RAW=$(mktemp -d)
SANDBOX=$(cd "$SANDBOX_RAW" && pwd -P)
trap 'safe_delete_tree "$SANDBOX"' EXIT

write_skill() {
  local dir="$1" name="$2"
  mkdir -p "$dir"
  cat > "$dir/SKILL.md" << EOF
---
name: $name
description: Use when testing panorama golden fixture for $name.
---

# $name

Panorama golden body for $name with enough content for the scanner.
EOF
}

setup_sandbox() {
  # 齐全：源 + 三 Agent 投影
  write_skill "$SANDBOX/.agents/skills/complete-skill" "complete-skill"
  mkdir -p "$SANDBOX/.claude/skills" "$SANDBOX/.cursor/skills" "$SANDBOX/.codex/skills"
  ln -s "$SANDBOX/.agents/skills/complete-skill" "$SANDBOX/.claude/skills/complete-skill"
  ln -s "$SANDBOX/.agents/skills/complete-skill" "$SANDBOX/.cursor/skills/complete-skill"
  ln -s "$SANDBOX/.agents/skills/complete-skill" "$SANDBOX/.codex/skills/complete-skill"

  # 仅源
  write_skill "$SANDBOX/.agents/skills/source-only-skill" "source-only-skill"
  cat > "$SANDBOX/.agents/.skill-lock.json" << 'EOF'
{
  "version": 3,
  "skills": {
    "source-only-skill": {
      "source": "example/panorama-fixtures",
      "sourceType": "github",
      "sourceUrl": "https://github.com/example/panorama-fixtures.git",
      "skillPath": "skills/source-only-skill/SKILL.md",
      "skillFolderHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "installedAt": "2099-01-02T03:04:05.000Z",
      "updatedAt": "2099-06-07T08:09:10.000Z"
    }
  }
}
EOF

  # 部分投影：仅 Claude 有投影（第八类）
  write_skill "$SANDBOX/.agents/skills/partial-skill" "partial-skill"
  ln -s "$SANDBOX/.agents/skills/partial-skill" "$SANDBOX/.claude/skills/partial-skill"

  # 断链
  write_skill "$SANDBOX/.agents/skills/broken-link-skill" "broken-link-skill"
  ln -s "$SANDBOX/.agents/skills/does-not-exist" "$SANDBOX/.claude/skills/broken-link-skill"

  # 撞名：两个真实目录同名异内容（备份名不同路径 — scan 用同名 real dirs）
  write_skill "$SANDBOX/.agents/skills/collision-skill" "collision-skill"
  mkdir -p "$SANDBOX/.claude/skills-extra"
  # 放在另一发现根下的真实目录以触发 name_collisions（.gemini/skills）
  write_skill "$SANDBOX/.gemini/skills/collision-skill" "collision-skill"
  # 改内容制造异哈希
  echo "different body for collision" >> "$SANDBOX/.gemini/skills/collision-skill/SKILL.md"

  # 清单漂移：写入 catalog + 假 collection INDEX（批准 ghost-member，磁盘无）
  mkdir -p "$SANDBOX/Library/Application Support/skills-refiner"
  mkdir -p "$SANDBOX/.agents/collections/demo-collection"
  cat > "$SANDBOX/.agents/collections/demo-collection/INDEX.json" << 'EOF'
{
  "schema_version": "skills-refiner.managed-collection.index.v2",
  "members": [{ "name": "ghost-member", "relative_path": "ghost-member", "tree_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000" }],
  "resources": []
}
EOF
  cat > "$SANDBOX/Library/Application Support/skills-refiner/catalog.json" << EOF
{
  "schema_version": "skills-refiner.collection-catalog.v1",
  "updated_at": "2026-07-22T00:00:00.000Z",
  "collections": {
    "demo": {
      "collection_id": "demo",
      "operation_id": "demo-aaaaaaaaaaaa",
      "plan_hash": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      "source": {
        "provider": "github",
        "repository_id": "example/demo",
        "resolved_revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "artifact_digest": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
      },
      "collection_root": "$SANDBOX/.agents/collections/demo-collection",
      "recovery_plan": "$SANDBOX/Library/Application Support/skills-refiner/recovery/operations/demo-aaaaaaaaaaaa/plan.json",
      "lifecycle": {
        "receipt_history": "absent",
        "plan_created_at": "2026-07-22T00:00:00.000Z",
        "first_activated_at": "2026-07-22T00:00:00.000Z",
        "current_generation_activated_at": "2026-07-22T00:00:00.000Z"
      }
    }
  }
}
EOF
}

echo "=== skills-panorama CLI sandbox ==="
setup_sandbox

# 直接用 Node 跑 CLI，注入假 collection list 较难；集成路径：
# 1) 跑真实 scan 编排（catalog INDEX 通过 collect 的 collection list 可能拿不到 demo）
# 2) 因此对 ghost-member：用纯函数路径已在 node:test 覆盖；此处验证 scan 编排 + 落盘 + 四类磁盘金样

export SKILLS_REFINER_NODE_BIN="$NODE24"
export HOME="$SANDBOX"

OUT=$("$PANORAMA_BIN" --yes --agents claude,cursor,codex --hygiene-root "$HYGIENE_ROOT" 2>&1)
CLI_STATUS=$?
echo "$OUT"
assert_eq "incomplete collector exits nonzero after writing evidence" "3" "$CLI_STATUS"

LATEST_JSON="$SANDBOX/Library/Application Support/skills-refiner/panorama/latest.json"
LATEST_MD="$SANDBOX/Library/Application Support/skills-refiner/panorama/latest.md"
LATEST_HTML="$SANDBOX/Library/Application Support/skills-refiner/panorama/latest.html"

assert_true "latest.json exists" test -f "$LATEST_JSON"
assert_true "latest.md exists" test -f "$LATEST_MD"
assert_true "latest.html exists" test -f "$LATEST_HTML"

SCHEMA=$("$NODE24" -e "const d=require('fs').readFileSync(process.argv[1],'utf8'); console.log(JSON.parse(d).schema_version)" "$LATEST_JSON")
assert_eq "schema_version" "skills-refiner.panorama.v2" "$SCHEMA"

COLLECTOR_STATUS=$("$NODE24" -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.collectors.status)" "$LATEST_JSON")
assert_eq "collector status preserves incomplete state" "DEGRADED" "$COLLECTOR_STATUS"

has_forbidden=$("$NODE24" -e "
const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const bad=[];
(function walk(v){ if(!v||typeof v!=='object')return; for(const k of Object.keys(v)){ if(k==='installed'||k==='ready') bad.push(k); walk(v[k]); } })(d);
console.log(bad.length?bad.join(','):'none');
" "$LATEST_JSON")
assert_eq "no installed/ready fields" "none" "$has_forbidden"

gap_of() {
  local name="$1"
  "$NODE24" -e "
const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));
const row=d.entries.find(e=>e.identity.name===process.argv[2]);
console.log(row?row.gap_class:'MISSING');
" "$LATEST_JSON" "$name"
}

assert_eq "complete → 齐全" "齐全" "$(gap_of complete-skill)"
assert_eq "source-only → 仅在源目录" "仅在源目录" "$(gap_of source-only-skill)"
assert_eq "partial → 部分 Agent 已出现" "部分 Agent 已出现" "$(gap_of partial-skill)"
assert_eq "broken → 链接损坏" "链接损坏" "$(gap_of broken-link-skill)"
assert_eq "same-name inventory → 暂无法判定" "暂无法判定" "$(gap_of collision-skill)"
assert_eq "ghost catalog → 清单与现实不符" "清单与现实不符" "$(gap_of ghost-member)"

LIFECYCLE=$($NODE24 -e '
const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const row=d.entries.find((entry)=>entry.identity.name==="source-only-skill");
const observation=row.provenance_lifecycle.variants[0].observations.find((item)=>item.lifecycle.installed_at!==null);
console.log([row.provenance_lifecycle.evidence_scope, observation.lifecycle.timestamp_semantics,
  observation.lifecycle.installed_at, observation.lifecycle.updated_at,
  observation.source.resolved_revision === null ? "null" : observation.source.resolved_revision].join(":"));
' "$LATEST_JSON")
assert_eq "entry lifecycle projects installer-declared receipt without revision" \
  "identity_variants:installer_declared:2099-01-02T03:04:05.000Z:2099-06-07T08:09:10.000Z:null" \
  "$LIFECYCLE"

assert_true "markdown has 八类导航" grep -q "部分 Agent 已出现" "$LATEST_MD"
assert_true "markdown has 字段对照" grep -q "字段对照" "$LATEST_MD"
assert_true "markdown has per-skill installer-declared lifecycle" grep -q "2099-01-02T03:04:05.000Z" "$LATEST_MD"
assert_true "HTML uses the fixed report template" grep -q 'panorama-report.v1' "$LATEST_HTML"
assert_true "HTML preserves lifecycle observations" grep -q '2099-01-02T03:04:05.000Z' "$LATEST_HTML"
assert_true "HTML embeds the complete authoritative document" "$NODE24" -e '
const fs=require("fs"),assert=require("assert/strict");
const html=fs.readFileSync(process.argv[1],"utf8");
const doc=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
assert.deepEqual(JSON.parse(html.match(/<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/)[1]),doc);
' "$LATEST_HTML" "$LATEST_JSON"
if grep -q "rm -rf" "$LATEST_MD"; then
  echo -e "  ${RED}✗${NC} markdown forbids rm -rf"
  FAIL=$((FAIL + 1))
else
  echo -e "  ${GREEN}✓${NC} markdown forbids rm -rf"
  PASS=$((PASS + 1))
fi

# --share 脱敏
"$PANORAMA_BIN" --yes --agents claude,cursor,codex --hygiene-root "$HYGIENE_ROOT" --share >/dev/null 2>&1
SHARE_JSON="$SANDBOX/Library/Application Support/skills-refiner/panorama/share.json"
SHARE_HTML="$SANDBOX/Library/Application Support/skills-refiner/panorama/share.html"
assert_true "share.json exists" test -f "$SHARE_JSON"
assert_true "share.html exists" test -f "$SHARE_HTML"
share_has_sandbox=$("$NODE24" -e "
const t=require('fs').readFileSync(process.argv[1],'utf8');
console.log(t.includes(process.argv[2])?'yes':'no');
" "$SHARE_JSON" "$SANDBOX")
assert_eq "share redacts sandbox home" "no" "$share_has_sandbox"
assert_true "share HTML is redacted before rendering" "$NODE24" -e '
const fs=require("fs"),assert=require("assert/strict");
const html=fs.readFileSync(process.argv[1],"utf8");
const doc=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
assert(!html.includes(process.argv[3]));
assert.deepEqual(JSON.parse(html.match(/<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/)[1]),doc);
' "$SHARE_HTML" "$SHARE_JSON" "$SANDBOX"

for private_output in "$LATEST_JSON" "$LATEST_MD" "$LATEST_HTML" "$SHARE_JSON" "$SHARE_HTML" "$SANDBOX/Library/Application Support/skills-refiner/panorama/share.md"; do
  mode=$("$NODE24" -e "console.log((require('fs').statSync(process.argv[1]).mode & 0o777).toString(8))" "$private_output")
  assert_eq "private output mode 0600: $(basename "$private_output")" "600" "$mode"
done

# 零交互 --stdout-only
STDOUT_JSON=$("$PANORAMA_BIN" --yes --agents claude --hygiene-root "$HYGIENE_ROOT" --stdout-only 2>/dev/null)
assert_json_variable "stdout-only emits JSON" STDOUT_JSON ''

# `all` 必须来自 scanner topology，且不能把权威源目录误当成 Agent。
ALL_STDOUT_JSON=$("$PANORAMA_BIN" --yes --agents all --hygiene-root "$HYGIENE_ROOT" --stdout-only 2>/dev/null)
assert_json_variable "--agents all discovers every present Agent root" ALL_STDOUT_JSON '
const locations=d.agents.map((agent)=>agent.location);
for (const expected of [".claude/skills", ".cursor/skills", ".codex/skills", ".gemini/skills"]) {
  if (!locations.includes(expected)) process.exit(1);
}
if (locations.includes(".agents/skills")) process.exit(1);
'

# 大型 stdout 必须完整排空。真实全机矩阵会轻易超过 pipe buffer；过去
# direct-entrypoint 在 write 后立即 process.exit，产生可复现的截断 JSON。
large_index=1
while [ "$large_index" -le 260 ]; do
  write_skill "$SANDBOX/.agents/skills/large-output-$large_index" "large-output-$large_index"
  large_index=$((large_index + 1))
done
LARGE_STDOUT_JSON=$("$PANORAMA_BIN" --yes --agents claude,cursor,codex \
  --hygiene-root "$HYGIENE_ROOT" --stdout-only 2>"$SANDBOX/large-output.stderr")
LARGE_STATUS=$?
if [ "$LARGE_STATUS" -ne 3 ] || [ -z "$LARGE_STDOUT_JSON" ]; then
  cat "$SANDBOX/large-output.stderr" >&2
fi
assert_eq "large stdout-only preserves incomplete collector status" "3" "$LARGE_STATUS"
assert_json_variable "large stdout-only JSON is complete" LARGE_STDOUT_JSON \
  'if(d.entries.length < 260) process.exit(1)'

echo ""
# Offline mode must never require a HOME, a live collector, or installation files.
"$NODE24" --input-type=module - "$SANDBOX" <<'JS'
import { writeFileSync } from 'node:fs';
const root = process.argv[2];
for (const day of [1, 2, 3]) {
  const report = {
    schema_version: 'skills-refiner.panorama.v2', generation_id: 'case-' + day,
    generated_at: '2026-01-0' + day + 'T00:00:00Z', agents: [], entries: [],
    collectors: { status: day === 3 ? 'DEGRADED' : 'COMPLETE' },
  };
  writeFileSync(root + '/report-' + day + '.json', JSON.stringify(report));
}
JS
earlier="$SANDBOX/report-1.json"
later="$SANDBOX/report-2.json"
compare_offline() {
  HOME="$SANDBOX/no-home" "$PANORAMA_BIN" --compare-local "$@"
}
offline=$(compare_offline "$earlier" "$later")
assert_eq "offline comparison exit" 0 "$?"
assert_json_variable "offline comparison contract" offline \
  'if (d.schema !== "panorama-comparison.v1" || d.rows.length) process.exit(1)'
ln -s "$SCRIPT_DIR" "$SANDBOX/linked-panorama"
linked=$(HOME="$SANDBOX/no-home" "$SANDBOX/linked-panorama/bin/skill-panorama.sh" --compare-local "$earlier" "$later")
assert_eq "symlinked launcher exit" 0 "$?"
assert_eq "symlinked skill root preserves complete stdout" "$offline" "$linked"
page=$(compare_offline "$earlier" "$later" --html)
assert_eq "offline HTML exit" 0 "$?"
assert_true "offline HTML without collectors" grep -q '与基线比较' <<< "$page"
offline=$(compare_offline "$earlier" "$SANDBOX/report-3.json" 2>/dev/null)
assert_eq "partial data stays degraded" 3 "$?"
assert_json_variable "partial comparison remains inspectable" offline \
  'if (d.after.collector !== "DEGRADED") process.exit(1)'
for flag in --share --baseline --governance --copy-cwd --yes --agents; do
  compare_offline "$earlier" "$later" "$flag" >/dev/null 2>&1
  assert_eq "reject mixed mode $flag" 2 "$?"
done
compare_offline "$later" "$earlier" >/dev/null 2>&1
assert_eq "reject reversed generations" 2 "$?"
assert_true "offline mode does not create HOME" test ! -e "$SANDBOX/no-home"

# A fresh HOME has no receipts. No wizard, no collection, no state writes.
mkdir "$SANDBOX/history-home"
history_json=$(HOME="$SANDBOX/history-home" "$PANORAMA_BIN" --history-local 2>/dev/null)
assert_eq "no active receipt is degraded" 3 "$?"
assert_json_variable "empty historical window" history_json \
  'if (d.schema !== "skills-refiner.discovery-history.v1" || d.operations.length) process.exit(1)'
assert_eq "no controller or panorama files created" "" "$(ls -A "$SANDBOX/history-home")"
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]

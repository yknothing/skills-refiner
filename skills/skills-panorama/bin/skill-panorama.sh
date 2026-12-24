#!/usr/bin/env bash
# skill-panorama — 技能全景只读入口（编排 skill-scan / collection，不写突变）。

set -o pipefail

SCRIPT_PARENT="${BASH_SOURCE[0]%/*}"
[ "$SCRIPT_PARENT" = "${BASH_SOURCE[0]}" ] && SCRIPT_PARENT=.
# Node resolves its entry module physically, including symlinked skill roots.
SCRIPT_DIR="$(cd "$SCRIPT_PARENT" && pwd -P)" || exit 2
LIB_DIR="$(cd "$SCRIPT_DIR/../lib" && pwd)"

JSON_REQUESTED=false
for arg in "$@"; do
    [ "$arg" = "--json" ] && JSON_REQUESTED=true
    [ "$arg" = "--stdout-only" ] && JSON_REQUESTED=true
done

bootstrap_error() {
    if $JSON_REQUESTED; then
        printf '%s\n' '{"schema_version":"skills-refiner.panorama.v1","status":"unsupported","error_code":"node_runtime_unavailable"}'
    fi
    echo "[ERROR] skill-panorama 需要 Node.js major 24" >&2
    exit 3
}

print_help() {
    cat <<'EOF'
技能全景 (skill-panorama)

只读编排现有收集器，以固定模板生成同代次 JSON、Markdown、HTML 全景报告。
不删除、不改软链、不改控制清单。

用法:
  skill-panorama [--agents claude,cursor,codex] [--yes] [--json]
                 [--governance] [--baseline FILE] [--magpie-library FILE] [--supplement FILE]
                 [--stdout-only] [--share] [--copy-cwd] [--help]

  skill-panorama --compare-local BEFORE.json AFTER.json [--html]
  skill-panorama --history-local [--evidence-dir DIR] [--html]

历史核对依赖同级 skill-hygiene。只读已保存记录，不运行探针或修改配置。

离线比较同一台机器、同一路径范围的两份私有报告。仅写标准输出，默认 JSON。
详见: skills/skills-panorama/SKILL.md
EOF
}

for arg in "$@"; do
    case "$arg" in
        --help|-h)
            print_help
            exit 0
            ;;
    esac
done

NODE_BIN="${SKILLS_REFINER_NODE_BIN:-node}"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    bootstrap_error
fi

NODE_MAJOR="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null)" || bootstrap_error
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -ne 24 ]; then
    bootstrap_error
fi

exec "$NODE_BIN" "$LIB_DIR/panorama-cli.mjs" "$@"

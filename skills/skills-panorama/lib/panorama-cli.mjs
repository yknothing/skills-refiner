/**
 * 技能全景 CLI：编排收集器 → 六列 → 八类缺口 → 写出 latest.*
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdin as input } from 'node:process';

import {
  DEFAULT_AGENT_COVERAGE,
  EXIT_CODES,
  PANORAMA_IDENTITY,
} from './panorama-constants.mjs';
import {
  detectCoverageChanges,
  detectNewAgentLocations,
  loadCoverageConfig,
  markAgentPresence,
  parseAgentsFlag,
  runCoverageWizard,
  saveCoverageConfig,
  shouldRunWizard,
} from './panorama-config.mjs';
import { governanceSnapshot } from './panorama-governance.mjs';
import { collectPanoramaInputs } from './panorama-collect.mjs';
import { normalizePanoramaRows } from './panorama-normalize.mjs';
import { attachGapClasses } from './panorama-gaps.mjs';
import { buildPanoramaDocument, writePanoramaOutputs } from './panorama-render.mjs';

/**
 * 打印帮助。
 */
function printHelp() {
  const text = `技能全景 (${PANORAMA_IDENTITY.cliName})

只读编排 skill-scan 与 collection/catalog，生成中文全景报告（八类缺口导航）。
不删除、不改软链、不改控制清单。

用法:
  ${PANORAMA_IDENTITY.cliName} [选项]

选项:
  --agents <list>   逗号分隔 Agent id/location，或 all（全部已发现 Agent；零交互）
  --yes             非交互：使用已存配置或默认三件套
  --stdout-only     不落盘，摘要到 stdout（JSON+标记）
  --copy-cwd        额外复制最新报告到 cwd（真名路径；分享请用 --share）
  --share           额外写出脱敏 share.json / share.md / share.html
  --json            stdout 打印权威 JSON（仍默认写 latest.*，除非 --stdout-only）
  --skip-provenance-tree  转发给 skill-scan（默认开启）
  --no-skip-provenance-tree  关闭上述加速
  --governance      核对所有已发现入口和技能目录的文件摘要
  --history-local [--evidence-dir DIR] [--html]  只读本机控制器历史，按需补充带 SHA256SUMS 的目录
  --compare-local BEFORE AFTER [--html]  仅比较同一机器的两份私有报告，按时间先后，输出到 stdout
  --baseline <file> 与保留的全景 JSON 基线比较，自动启用 --governance
  --selection-policy <file> 按 Agent、名称、物理路径和目录摘要核对本地选择
  --observed-catalog <file> 配合选择策略读取独立采集的宿主目录
  --supplement <file>  只读补充项目、插件和系统技能目录的明确清单
  --magpie-library <file>  只读对照 Magpie 的 library.json，自动启用 --governance
  --hygiene-root <path>  显式指定 skill-hygiene 根目录
  --help, -h        显示帮助
`;
  process.stdout.write(text);
}

/**
 * 解析 CLI 参数。
 * @param {string[]} argv
 */
export function parseArgv(argv) {
  const options = {
    agents: null,
    yes: false,
    stdoutOnly: false,
    copyCwd: false,
    share: false,
    jsonStdout: false,
    skipProvenanceTree: true,
    hygieneRoot: null,
    help: false,
  };
  if (argv.includes('--history-local')) {
    const archives = [];
    let format;
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--evidence-dir' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
        archives.push(resolve(argv[++i]));
      } else if (!format && ['--json', '--html', '--stdout-only'].includes(argv[i])) {
        format = argv[i];
      } else throw new Error('历史核对仅接受 --history-local [--evidence-dir DIR] [--html]');
    }
    if (argv[0] !== '--history-local') throw new Error('历史核对不能与其他模式混用');
    return { ...options, archives, stdoutOnly: true, html: format === '--html' };
  }
  if (argv.includes('--compare-local')) {
    const [flag, before, after, format] = argv;
    if (flag !== '--compare-local' || !before || !after || before.startsWith('-') || after.startsWith('-')
        || argv.length > 4 || (format !== undefined && !['--html', '--json', '--stdout-only'].includes(format))) {
      throw new Error('离线比较只接受 --compare-local BEFORE AFTER [--html]，不可与采集或分享选项混用');
    }
    return { ...options, stdoutOnly: true, reports: [resolve(before), resolve(after)], html: format === '--html' };
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    switch (token) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--yes':
        options.yes = true;
        break;
      case '--stdout-only':
        options.stdoutOnly = true;
        break;
      case '--copy-cwd':
        options.copyCwd = true;
        break;
      case '--share':
        options.share = true;
        break;
      case '--json':
        options.jsonStdout = true;
        break;
      case '--skip-provenance-tree':
        options.skipProvenanceTree = true;
        break;
      case '--no-skip-provenance-tree':
        options.skipProvenanceTree = false;
        break;
      case '--agents': {
        index += 1;
        if (index >= argv.length) throw new Error('--agents 需要参数');
        options.agents = argv[index];
        break;
      }
      case '--governance':
        options.governance = true;
        break;
      case '--selection-policy':
      case '--observed-catalog':
      case '--baseline':
      case '--supplement':
      case '--magpie-library': {
        const key = token === '--selection-policy' ? 'selectionFile' : token === '--observed-catalog' ? 'catalogFile'
          : token === '--baseline' ? 'baseline' : token === '--supplement' ? 'supplementFile' : 'library';
        if (!argv[index + 1] || argv[index + 1].startsWith('-') || options[key]) throw new Error('需要唯一的文件路径');
        options[key] = resolve(argv[++index]);
        options.governance = true;
        break;
      }
      case '--hygiene-root': {
        index += 1;
        if (index >= argv.length) throw new Error('--hygiene-root 需要参数');
        options.hygieneRoot = resolve(argv[index]);
        break;
      }
      default:
        throw new Error(`未知参数: ${token}`);
    }
  }
  if (options.governance) {
    if (options.agents && options.agents !== 'all') throw new Error('全局治理需要 --agents all');
    if (options.share || options.copyCwd) throw new Error('治理明细仅支持私有输出');
    if (options.catalogFile && !options.selectionFile) throw new Error('宿主目录需要配套选择策略');
    if (options.baseline || options.selectionFile) options.stdoutOnly = true;
    options.agents = 'all';
    options.skipProvenanceTree = false;
  }
  return options;
}

/**
 * 解析最终 Agent 覆盖（含可选向导）。
 * @param {{ home: string, options: object, topology: object }} params
 */
async function resolveCoverageWithWizard(params) {
  const { home, options, topology } = params;
  const notes = [];
  const isTty = Boolean(input.isTTY);
  const interactiveAllowed = isTty && !options.yes && !options.agents;

  if (options.agents) {
    const agents = markAgentPresence(home, parseAgentsFlag(options.agents, topology));
    notes.push('使用命令行 --agents，未做交互确认');
    return { agents, interactiveConfirmed: false, notes };
  }

  let current = loadCoverageConfig(home)?.agents ?? DEFAULT_AGENT_COVERAGE.map((item) => ({ ...item }));
  const discovered = Object.keys(topology ?? {});
  const { newRoots, missingSelected } = detectCoverageChanges(current, discovered, home);
  const changeDetected = newRoots.length > 0 || missingSelected.length > 0;
  const hasConfig = Boolean(loadCoverageConfig(home));

  if (shouldRunWizard({
    interactiveAllowed,
    forceWizard: false,
    hasConfig,
    changeDetected: hasConfig && changeDetected,
  }) || (interactiveAllowed && !hasConfig)) {
    const wizardCurrent = hasConfig ? current : DEFAULT_AGENT_COVERAGE.map((item) => ({ ...item }));
    const extras = detectNewAgentLocations(topology);
    const chosen = await runCoverageWizard({
      home,
      current: wizardCurrent,
      newRoots: extras.length > 0 ? extras : newRoots,
      missingSelected,
    });
    saveCoverageConfig(home, chosen);
    return {
      agents: markAgentPresence(home, chosen),
      interactiveConfirmed: true,
      notes: ['已通过交互向导确认 Agent 覆盖'],
    };
  }

  if (!hasConfig) {
    saveCoverageConfig(home, current);
    notes.push('缺配置：写入默认三件套');
  }
  if (!interactiveAllowed) {
    notes.push('非交互或 --yes：未做交互确认');
  }
  if (changeDetected && !interactiveAllowed) {
    notes.push(`检测到覆盖变化但未交互：新根=${newRoots.join('|') || '无'}; 缺失=${missingSelected.join('|') || '无'}`);
  }

  return {
    agents: markAgentPresence(home, current),
    interactiveConfirmed: false,
    notes,
  };
}

/**
 * CLI 主流程。
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function runPanoramaCli(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgv(argv);
  } catch (error) {
    process.stderr.write(`[ERROR] ${error.message}\n`);
    return EXIT_CODES.invalid;
  }
  if (options.help) {
    printHelp();
    return EXIT_CODES.ok;
  }

  if (options.archives) {
    try {
      const { readHistoryInputs } = await import('./panorama-history-input.mjs');
      const { buildHistory } = await import('./panorama-history.mjs');
      const history = buildHistory(readHistoryInputs(process.env.HOME, options.archives));
      const output = options.html
        ? (await import('./panorama-history-html.mjs')).renderHistoryHtml(history)
        : JSON.stringify(history, null, 2);
      process.stdout.write(output + '\n');
      if (!history.operations.some((o) => o.activation)) {
        process.stderr.write('[DEGRADED] 缺少已提交的配置生效回执。\n');
        return EXIT_CODES.collectorFailed;
      }
      return EXIT_CODES.ok;
    } catch (error) {
      const reason = error.code === 'ERR_MODULE_NOT_FOUND' ? 'requires_sibling_skill_hygiene'
        : /^[a-z0-9_]+$/u.test(error.message) ? error.message : error.code ?? 'invalid_input';
      process.stderr.write(`[ERROR] 无法验证控制器历史 (${reason})，未启动采集。\n`);
      return EXIT_CODES.invalid;
    }
  }
  if (options.reports) {
    try {
      const { readComparison } = await import('./panorama-compare.mjs');
      const result = readComparison(...options.reports);
      const output = options.html
        ? (await import('./panorama-html.mjs')).renderComparisonHtml(result)
        : JSON.stringify(result.comparison, null, 2);
      process.stdout.write(output + '\n');
      if (result.reports.some((d) => d.collectors.status !== 'COMPLETE' || d.governance?.complete === false)) {
        process.stderr.write('[DEGRADED] 报告不完整，仅供局部核对。\n');
        return EXIT_CODES.collectorFailed;
      }
      return EXIT_CODES.ok;
    } catch (error) {
      const reason = /^[a-z0-9_]+$/u.test(error.message) ? error.message : 'invalid_input';
      process.stderr.write(`[ERROR] 无法比较两份本地报告 (${reason})。请核对格式、来源与先后顺序。\n`);
      return EXIT_CODES.invalid;
    }
  }

  const home = resolve(process.env.HOME ?? '');
  if (!home || !existsSync(home)) {
    process.stderr.write('[ERROR] HOME 无效\n');
    return EXIT_CODES.invalid;
  }

  const collected = collectPanoramaInputs({
    home,
    hygieneRoot: options.hygieneRoot ?? undefined,
    skipProvenanceTree: options.skipProvenanceTree,
  });
  if (!collected.ok) {
    process.stderr.write(`[ERROR] ${collected.error}\n`);
    return EXIT_CODES.collectorFailed;
  }

  const coverage = await resolveCoverageWithWizard({
    home,
    options,
    topology: collected.scan.topology ?? {},
  });

  const normalized = normalizePanoramaRows({
    scan: collected.scan,
    agents: coverage.agents,
    approvedNames: collected.approvedNames,
    approvedMembers: collected.approvedMembers,
    catalog: collected.catalog,
    collectionRoots: collected.collectionRoots ?? [],
  });
  const rows = attachGapClasses(normalized.rows, { catalogMode: normalized.catalog_mode });
  const doc = buildPanoramaDocument({
    rows,
    agents: coverage.agents,
    catalogMode: normalized.catalog_mode,
    interactiveConfirmed: coverage.interactiveConfirmed,
    notes: [...coverage.notes, ...collected.collectorNotes],
    commands: collected.commands,
    collectorNotes: collected.collectorNotes,
    collectorStatus: collected.collectorStatus,
    completeness: collected.completeness,
    degradedReasons: collected.degradedReasons,
    collectorBlockers: collected.collectorBlockers,
    managedCollections: collected.collectionList?.collections ?? [],
    runtimeStatus: collected.runtimeStatus,
    runtimeProfileStatus: collected.runtimeProfileStatus,
  });

  let written;
  try {
    if (options.governance) {
      doc.governance = governanceSnapshot({
        doc, scan: collected.scan, home, library: options.library, baseline: options.baseline,
        selectionFile: options.selectionFile, catalogFile: options.catalogFile,
        receiptCheck: !options.skipProvenanceTree, supplementFile: options.supplementFile,
      });
    }
    written = writePanoramaOutputs({
      home,
      doc,
      stdoutOnly: options.stdoutOnly,
      copyToCwd: options.copyCwd,
      share: options.share,
    });
  } catch (error) {
    process.stderr.write(`[ERROR] 无法安全写入 panorama 输出: ${error.message}\n`);
    return EXIT_CODES.invalid;
  }

  if (options.stdoutOnly) {
    process.stdout.write(`${JSON.stringify(written.stdout.json, null, 2)}\n`);
  } else if (options.jsonStdout) {
    process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  } else {
    process.stdout.write(`技能全景已写入:\n`);
    process.stdout.write(`  JSON: ${written.jsonPath}\n`);
    process.stdout.write(`  Markdown: ${written.mdPath}\n`);
    process.stdout.write(`  HTML: ${written.htmlPath}\n`);
    if (written.shareJsonPath) {
      process.stdout.write(`  可分享(脱敏): ${written.shareJsonPath}\n`);
      process.stdout.write(`  可分享 Markdown: ${written.shareMdPath}\n`);
      process.stdout.write(`  可分享 HTML: ${written.shareHtmlPath}\n`);
    }
    process.stdout.write(`条目 ${doc.summary.total}；齐全 ${doc.summary.gap_counts['齐全']}；缺口见报告。\n`);
  }
  if (doc.governance) {
    const { comparison, complete } = doc.governance;
    if (!complete || comparison?.status === 'incomplete') {
      process.stderr.write('[DEGRADED] 治理证据不完整或基线范围不同。\n');
      return EXIT_CODES.collectorFailed;
    }
    if (comparison?.status === 'changed' || doc.governance.mismatched_pins || doc.governance.selection_audit?.review) return 4;
  }
  if (collected.collectorStatus !== 'COMPLETE') {
    process.stderr.write(`[DEGRADED] 收集器不完整: ${collected.degradedReasons.join(', ')}\n`);
    return EXIT_CODES.collectorFailed;
  }
  return EXIT_CODES.ok;
}

import { pathToFileURL } from 'node:url';

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  // Do not force process.exit() after writing a potentially large panorama.
  // stdout may be a pipe and process.stdout.write() is asynchronous there;
  // natural event-loop shutdown is what guarantees the complete JSON reaches
  // the consumer before the requested exit status is observed.
  runPanoramaCli().then((code) => {
    process.exitCode = code;
  });
}

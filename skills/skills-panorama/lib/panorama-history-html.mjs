import { facts, fillTemplate, html, scriptJson, timestamp } from './panorama-html.mjs';

const label = {
  path_match: '目录路径一致', name_only: '仅名称一致', blocked: '探针受阻', missing: '无后测',
  unbound: '环境或版本不符', review: '目录有差异', inactive: '未确认生效',
  mirror: '镜像目录', isolated: '隔离目录', archive: '独立目录', retry: '多次观测',
};
const basis = {
  enabled_members: '集合成员扣除 Codex 禁用路径', planned_links: 'Claude 计划链接',
  observed_policy: 'Cursor 仅观察，使用探针记录的预期名单',
};
const names = (a) => a == null ? '无法判定' : a.join('、') || '无';
const versions = (items) => items.map((v) => `${v.collection} · ${v.revision.slice(0, 12)}`).join(' / ');

function renderAttempt(t, i) {
  const diff = t.changes;
  return `<section class="variant"><h3>${i ? `第 ${i + 1} 次` : '首次'} · ${label[t.status]}</h3>
    ${facts([['观测时间', timestamp(t.at)], ['构建', t.build], ['工作目录', t.cwd],
      ['执行与解析', [t.execution, t.failure, t.decode].join(' / ')], ['进程退出码', t.exitCode ?? '未取得'],
      ['目录名称数', t.status === 'blocked' ? '探针受阻，不计入发现' : t.rawCount],
      ['受管名称', t.observed ? t.observed.length : '待证'], ['根目录核对', t.rootComparison],
      ['关联限制', names(t.issues)], ['未发现', names(t.missing)], ['额外发现', names(t.extra)],
      ['未核对路径', names(t.wrongPath)], ['已退役', names(t.retired)]])}
    <p class="small muted">${diff
      ? `相对计划前同目录、同类会话的观测（${timestamp(diff.at)}）新增 ${html(names(diff.appeared))}，不再出现 ${html(names(diff.noLongerSeen))}。`
      : '缺少可比的前后观测，不推断增删。'}</p>
    <details class="evidence"><summary>集合版本与生效时间 · ${t.versions.length} 组</summary>
      ${t.versions.map((v) => `<h3>${html(v.collection)}</h3>${facts([
        ['来源计划', v.plannedRevision], ['生效回执', timestamp(v.activatedAt)], ['事务提交', timestamp(v.committedAt)],
        ['探针绑定', v.revision], ['操作号', v.operation]])}`).join('')}</details>
    <details class="evidence"><summary>查看名单与原始依据</summary>
    ${facts([['预期', names(t.expected)], ['观察到', names(t.observed)], ['会话', t.session],
      ['本次证据', t.evidence], ['前次证据', diff?.evidence], ['探针记录的集合', versions(t.versions)]])}
    <pre>${html(JSON.stringify(t.versions, null, 2))}</pre></details>
  </section>`;
}

function hostCard(o, host) {
  const seen = host.attempts;
  const tags = [...new Set([host.first, host.last, ...seen.map((t) => t.status)])];
  if (seen.length > 1) tags.push('retry');
  const status = seen.length > 1 ? `${label[host.first]} → ${label[host.last]}` : label[host.last];
  const title = `${host.agent} · ${timestamp(o.activation ?? o.generatedAt)}`;
  const info = seen.at(-1);
  const sub = info ? `${seen.length} 次 · ${info.build} · ${info.cwd}` : o.state;
  return {
    host: host.agent, title, sub, status, tags,
    review: tags.some((s) => ['blocked', 'missing', 'unbound', 'review', 'inactive'].includes(s)),
    search: JSON.stringify([o.operation, host, host.agent === 'claude' ? o.plannedLinks
      : host.agent === 'codex' ? o.disabledPaths : []]),
    body: `${info ? `<p class="small">本组最后一次探针记录的集合 · ${html(versions(info.versions))}</p>` : ''}
      <div class="fact">${facts([['控制器', o.state], ['计划时间', timestamp(o.generatedAt)],
      ['生效时间', timestamp(o.activation)], ['事务提交', timestamp(o.committedAt)],
      ['观察截止', o.until ? timestamp(o.until) : '未见下一次配置'],
      ['预期依据', basis[host.basis]], ['操作号', o.operation]])}</div>
      <details class="evidence"><summary>计划与部署摘要</summary>
        ${facts([['计划', o.planHash], ['策略', o.policy], ['部署', o.deployment],
        ['Claude 链接', names(o.plannedLinks)], ['Codex 禁用路径', names(o.disabledPaths)]])}</details>
      ${seen.map(renderAttempt).join('') || '<p>缺少有效窗口内的后测记录，不推断失败或成功。</p>'}`,
  };
}

function archiveCard(item) {
  const tag = item.scope === 'unbound' ? 'archive' : item.scope;
  return {
    host: item.host, title: `${item.host} · ${timestamp(item.at)}`, sub: `${item.count} 个不同名称`,
    status: label[tag], tags: [tag], review: false, search: JSON.stringify(item),
    body: `<p class="notice">独立目录缺少部署绑定。仅按记录时间与当时最近提交的集合比对同名项，不证明版本命中、真实加载或当前启用。</p>
      ${facts([['环境', label[tag]], ['不同名称', item.count], ['排除禁用项', item.disabled], ['输入摘要', item.source]])}
      ${item.candidates.map((c) => `<h3>${html(c.collection)}</h3>${facts([['候选操作', c.operation],
        ['候选修订', c.revision], ['同名项', names(c.sameNames)]])}`).join('') || '<p>没有可对照的同名项或采集时间。</p>'}`,
  };
}

export function renderHistoryHtml(history) {
  const ops = history.operations.toReversed();
  const hosts = ops.flatMap((o) => o.hosts.map((host) => hostCard(o, host)));
  const cards = [...hosts, ...history.archives.map(archiveCard)];
  const attempts = ops.flatMap((o) => o.hosts.flatMap((h) => h.attempts));
  const agents = [...new Set(cards.map((r) => r.host))].sort();
  const stats = [
    [ops.filter((o) => o.activation).length, '生效配置'], [history.versions.length, '集合计划 · 含回退'],
    [attempts.length, '窗口内探针'], [attempts.filter((r) => r.status === 'blocked').length, '受阻记录'],
    [history.archives.length, '独立目录'],
  ];
  return fillTemplate({
    TITLE: '技能全景 · 发布与发现', HEADING: '发布与发现', SUBTITLE: '核对版本计划、生效回执与各 Agent 的历史目录。',
    SNAPSHOT_LABEL: '私有 · 离线历史', STAMP: '按配置生效时间倒序',
    STATS: stats.map(([n, text]) => `<div class="stat"><strong>${n}</strong><span>${text}</span></div>`).join(''),
    NOTICE: '<p class="notice">历史观测只证明当时的目录。失败和重试分别保留，不能由名称或路径推断正文、路由及任务成功。</p>',
    SCOPE_LABEL: '查看全部集合版本、回退和未归入窗口的记录',
    GAP_COUNTS: history.versions.toReversed().map((v) => `<details class="evidence"><summary>${html(v.collection)} · ${html(v.revision.slice(0, 12))} · ${html(v.state)} · ${timestamp(v.createdAt)}</summary>
      ${facts([['操作号', v.operation], ['生效回执', timestamp(v.activatedAt)], ['提交时间', timestamp(v.committedAt)],
        ['来源修订', v.revision], ['计划摘要', v.planHash], ['成员', names(v.members)]])}</details>`).join('')
      + `<pre>${html(JSON.stringify(history.unassigned, null, 2))}</pre>`,
    STEPS: '', LIST_TITLE: '按 Agent 核对', LIST_HINT: '筛选命中任一次观测的记录。可搜索名称、操作号、修订或工作目录。',
    ALL_LABEL: '全部记录', GAP_LABEL: '全部结果',
    GAP_OPTIONS: Object.entries(label).map(([k, v]) =>
      `<option value="${k}">${v} · ${cards.filter((r) => r.tags.includes(k)).length}</option>`).join(''),
    EXTRA_FILTER: `<select id="host" aria-label="筛选 Agent"><option value="">全部 Agent</option>${agents.map((a) =>
      `<option value="${html(a)}">${html(a)}</option>`).join('')}</select>`,
    RESULT: `显示 ${cards.length} / ${cards.length} 条 · 全部记录`,
    ENTRY_LINKS: cards.map((r, i) => `<li><a class="entry-link" data-entry-link data-review="${r.review}" data-gap="${r.tags.join(' ')}"
      data-agents="${html(JSON.stringify([r.host]))}" data-search="${html(r.title + ' ' + r.search)}" href="#entry-${i}">
      <span class="entry-line"><span class="entry-name">${html(r.title)}</span><span class="tag${r.review ? ' review' : ''}">${r.status}</span></span>
      <span class="entry-context">${html(r.sub)}</span></a></li>`).join(''),
    ENTRY_DETAILS: cards.map((r, i) => `<details class="entry-detail" id="entry-${i}" data-entry-detail>
      <summary>${html(r.title)} · ${r.status}</summary><div class="detail-body">${r.body}</div></details>`).join(''),
    EMPTY_HIDDEN: cards.length ? 'hidden' : '', DETAIL_EMPTY_HIDDEN: cards.length ? 'hidden' : '',
    COLLECTOR_DETAILS: '', COLLECTION_DETAILS: '', RUNTIME_HINT: '补充清单中的历史备注独立于上述配置，不作为本次验证结果。',
    RUNTIME: history.coverage.map((item) => `<section class="runtime-adapter"><h3>${html(item.host)}</h3>
      <p>${html(item.note ?? '仅登记')}</p></section>`).join('') || '<p>未提供补充宿主清单。</p>',
    FOOTER: 'skills-refiner.discovery-history.v1 · 仅核对历史，不修改配置、策略或安装。',
    REPORT_JSON: scriptJson(history),
  });
}

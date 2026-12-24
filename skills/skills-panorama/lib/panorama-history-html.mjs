import { facts, fillTemplate, html, scriptJson, timestamp } from './panorama-html.mjs';

const label = {
  path_match: '目录路径一致', name_only: '仅名称一致', blocked: '探针受阻', missing: '无后测',
  unbound: '环境或版本不符', review: '目录有差异', inactive: '未确认生效',
  usage: '任务调用', native: '原生目录查询', body: '正文核对', mirror: '镜像目录', isolated: '隔离目录', archive: '独立目录', retry: '多次观测',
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
      ['解码问题', t.decodeError ?? '无'], ['正文加载', '未验证'], ['任务使用', '未验证'],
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

function reviewCard(review) {
  const action = {
    aligned: '已对齐', reconcile_base: '先核对分支基线', preserve_installed: '先保留安装端修改',
    review_registry: '核对源码登记成员和打包范围', review_draft: '审核工作副本', local_candidate: '本地候选，待登记',
    review_drift: '核对部署漂移', review_upgrade: '可评估升级', review_routes: '核对同名技能路由',
  }[review.next];
  const kinds = { conflict: '两端冲突', installed_only: '仅安装端', source_only: '仅源码侧',
    worktree_only: '工作副本覆盖提交', captured: '已含安装端修改' };
  return `<details class="evidence"><summary>${html(review.collection)} · ${html(review.head.slice(0, 12))} · ${action}</summary>
    ${facts([['控制器状态', review.state], ['登记版本', review.revision], ['源码 HEAD', review.head],
      ['源码范围改动路径数', review.sourceEditCount ?? '未核对'],
      ['包内有未提交修改', review.dirty ? '是' : '否'], ['本地有远端跟踪引用包含 HEAD', review.tracked ? '是' : '否'],
      ['包文件与安装一致', review.draft === review.installed ? '是' : '否'],
      ['工作副本摘要', review.draft], ['安装文件摘要', review.installed], ['来源摘要', review.source]])}
    <ul>${review.rows.map((r) => `<li>${kinds[r.kind]} · ${html(r.path)}</li>`).join('')}</ul>
    <p>仅对照包文件，不替代来源登记、控制器生效或宿主验证。</p></details>`;
}

const associations = {
  body_match: '窗口、路径与正文一致', missing_identity: '缺少入口或正文摘要',
  not_successful: '没有成功回执', no_member: '无可关联的登记成员', outside_window: '不在可核对的生效窗口内',
  other_path: '入口与登记路径不同', ambiguous: '存在多个候选版本',
  different_body: '返回正文与登记版本不同', artifact_unverified: '未能校验归档成员',
};

function usageCard(call) {
  const a = call.adoption ?? { status: 'missing_identity' };
  const status = { invoked: '工具返回成功', failed: '工具返回失败', requested: '只有调用请求' }[call.usage];
  return {
    host: call.host, title: `${call.host} · ${call.name}`, sub: a.revision ? timestamp(call.at) + ' · ' + a.revision.slice(0, 12) : timestamp(call.at),
    status, tags: ['usage'], review: call.usage !== 'invoked', search: JSON.stringify(call),
    body: `<p class="notice">只核对归档中同一会话、工作目录和调用编号的 Skill 工具事件。工具成功不证明正文版本、指令遵循或任务完成。</p>
      ${facts([['调用状态', status], ['版本关联', associations[a.status]],
        ...(a.revision ? [['窗口内版本', a.revision], ['生效操作', a.operation],
          ['其他版本相同正文', a.shared ? '已发现，无法仅凭正文区分' : '未观察到']] : []),
        ['工作目录', call.cwd], ['请求时间', timestamp(call.at)],
        ['返回时间', timestamp(call.completed)], ['返回内容摘要', call.digest ?? '未记录'], ['调用摘要', call.id], ['文件摘要', call.source]])}`,
  };
}

function bodyCard(b) {
  const isolated = b.method === 'isolated_invocation';
  const kind = { isolated_invocation: '隔离显式调用', read: '工具读取 · 完整性未证',
    matched_read: '首条读取与指定文件全文一致', partial_read: '限行或分段读取', body_read: '正文读取记录' }[b.method];
  const state = b.body === 'observed' ? '观察到正文' : '正文待证';
  return {
    host: b.host, title: `${b.host} · ${b.name ?? b.digest.slice(0, 12)}`, sub: kind,
    status: state, tags: ['body'], review: b.body !== 'observed', search: JSON.stringify(b),
    body: `<p class="notice">归档仅说明该次读取。全文匹配仅比对采集时指定的文件。读取本身不能证明日常使用、指令遵循或任务成功。</p>
      ${facts([['来源', kind], ['工作目录', b.cwd ?? '未记录'], ['读取时间', timestamp(b.at)], ['技能', b.name ?? '无名称记录'], ['正文加载', state],
        ['任务使用', '未验证'], ['正文摘要', b.digest], ['文件摘要', b.source],
        ...(isolated ? [['隔离进程退出码', b.exit]] : [])])}`,
  };
}

function archiveCard(item) {
  const n = item.native;
  if (n) {
    const ok = n.outcome === 'pass';
    const failure = n.error === 'menu_login_required' ? '等待登录'
      : n.error === 'menu_confirmation_required' ? '等待用户确认'
        : n.failure === 'permission_denied' ? '权限受限' : '探针受阻';
    return {
      host: item.host, title: `${item.host} · ${timestamp(item.at)}`,
      sub: `${item.archive} · ${ok ? item.count + ' 个不同名称 · ' : ''}${n.build}`,
      status: ok ? '已发现 · 未绑定版本' : failure, tags: ok ? ['native'] : ['native', 'blocked'],
      review: !ok || n.rejected > 0, search: JSON.stringify(item),
      body: `<p class="notice">本次查询独立于控制器。名称相同不能确认部署版本、加载路径或使用情况。</p>
        ${facts([['归档目录', item.archive], ['构建', n.build], ['工作目录', n.cwd], ['目录发现', ok ? '完整返回' : failure],
          ['进程退出码', n.exit ?? '未取得'], ['执行问题', n.failure], ['解码问题', n.error ?? '无'],
          ['目录行数', ok ? n.rows : '无法判定'], ['不同名称', item.count ?? '无法判定'],
          ['解析失败行数', ok ? n.rejected : '无法判定'], ['正文加载', '未验证'], ['任务使用', '未验证'],
          ['文件摘要', item.source]])}
        ${ok ? `<details class="evidence"><summary>查看本次名称</summary><p>${html(names(item.names))}</p></details>` : ''}`,
    };
  }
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
  const native = history.archives.filter((a) => a.native).sort((a, b) => b.at.localeCompare(a.at));
  const other = history.archives.filter((a) => !a.native);
  const cards = [...native.map(archiveCard), ...hosts, ...history.invocations.map(usageCard), ...history.bodies.map(bodyCard), ...other.map(archiveCard)];
  const attempts = ops.flatMap((o) => o.hosts.flatMap((h) => h.attempts));
  const agents = [...new Set(cards.map((r) => r.host))].sort();
  const matches = history.invocations.filter((c) => c.adoption?.status === 'body_match');
  const stats = [
    [ops.filter((o) => o.activation).length, '生效配置'], [history.versions.length, '集合计划 · 含回退'],
    [attempts.length, '窗口内探针'], [attempts.filter((r) => r.status === 'blocked').length, '受阻记录'],
    [history.archives.length, '独立查询与目录'], [history.bodies.length, '正文核对记录'],
    [history.invocations.length || '待证', '任务调用记录'], [matches.length, '窗口内入口与正文匹配'],
    [matches.filter((c) => c.adoption.shared).length, '其中多版本共用正文'],
  ];
  return fillTemplate({
    TITLE: '技能全景 · 发布与发现', HEADING: '发布与发现', SUBTITLE: '核对版本计划、生效回执与各 Agent 的历史目录。',
    SNAPSHOT_LABEL: '私有 · 离线历史', STAMP: '独立查询与配置历史分列',
    STATS: stats.map(([n, text]) => `<div class="stat"><strong>${n}</strong><span>${text}</span></div>`).join(''),
    NOTICE: '<p class="notice">先核对目录发现，再核对正文加载和任务使用。独立查询不绑定版本。隔离调用和正文读取均不能证明实际任务采用了技能。</p>',
    SCOPE_LABEL: '查看全部集合版本、回退和未归入窗口的记录',
    GAP_COUNTS: history.versions.toReversed().map((v) => `<details class="evidence"><summary>${html(v.collection)} · ${html(v.revision.slice(0, 12))} · ${html(v.state)} · ${timestamp(v.createdAt)}</summary>
      ${facts([['操作号', v.operation], ['生效回执', timestamp(v.activatedAt)], ['提交时间', timestamp(v.committedAt)],
        ['来源修订', v.revision], ['计划摘要', v.planHash], ['成员', names(v.members)]])}</details>`).join('')
      + `<pre>${html(JSON.stringify(history.unassigned, null, 2))}</pre>`,
    STEPS: (matches.length ? '<h2>调用与版本关联</h2><p>按调用发生时的生效窗口核对入口与正文。匹配不证明整个包的版本，也不区分受控调用与自然采用。未记录不表示未使用。</p>'
      + history.versions.toReversed().filter((v) => v.activatedAt && v.state === 'COMMITTED'
        && (matches.some((c) => c.adoption.collection === v.collection))).map((v) => {
        const events = matches.filter((c) => c.adoption.operation === v.operation);
        return '<p><strong>' + html(v.collection + ' · ' + v.revision.slice(0, 12)) + '</strong> · '
          + (events.length ? events.length + ' 次匹配 · ' + html(names([...new Set(events.map((c) => c.host + ' / ' + c.name))])) : '未见匹配') + '</p>';
      }).join('') : '')
      + (history.changes.length ? '<h2>本地修改与登记版本</h2>' + history.changes.map(reviewCard).join('') : '')
      + (history.coverage.some((r) => r.status)
      ? `<section class="steps">${history.coverage.filter((r) => r.status).map((r) =>
        `<div class="stat"><h2>${html(r.host)}</h2><p>${html(r.note)}</p></div>`).join('')}</section>` : ''),
    LIST_TITLE: '按 Agent 核对', LIST_HINT: '筛选命中任一次观测的记录。可搜索名称、操作号、修订或工作目录。',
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
    COLLECTOR_DETAILS: '', COLLECTION_DETAILS: '', RUNTIME_HINT: '按工作目录统计工具事件。未见记录不表示未使用。其它历史备注不能作为本次验证结果。',
    RUNTIME: history.coverage.map((item) => `<section class="runtime-adapter"><h3>${html(item.host)}</h3>
      <p>${item.status ? '' : '历史备注 · '}${html(item.note ?? '仅登记')}</p></section>`).join('') || '<p>未提供补充宿主清单。</p>',
    FOOTER: 'skills-refiner.discovery-history.v1 · 仅核对历史，不修改配置、策略或安装。',
    REPORT_JSON: scriptJson(history),
  });
}

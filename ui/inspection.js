import { el, field, panel, input, select, table, label, submit, errorBox, button, details } from './widgets.js';
import { action, request } from './router.js';

function reportName(reference) {
  return reference ? reference.document + ' v' + reference.revision : '—';
}

function signoffPanel(context, data) {
  const cards = data.coverage.stations.map(station => {
    const signed = station.decision?.items ?? [];
    const rows = station.items.map(item => {
      const approved = signed.find(row =>
        row.code === item.code && row.lot === item.lot && row.role === item.role);
      const changed = station.invalidated.find(row =>
        row.code === item.code && row.lot === item.lot && row.role === item.role);
      return [
        item.role, item.lot, item.title, label(item.result),
        reportName(approved?.reference ?? null),
        reportName(item.reference),
        changed ? '原 v' + (changed.earlier ?? '—') + ' → 现 v' + (changed.later ?? '—') : '',
      ];
    });
    const canSign = station.verdict === 'passed' && station.status !== 'signed';
    const signNote = el('p', { class: 'message' });
    const sign = button(station.decision ? '重新签认' : '岗位签认', async () => {
      sign.disabled = true;
      try {
        const body = { actor: station.station === 'chemical' ? 'qiu' : 'luo',
          request: crypto.randomUUID(),
          expectedVersion: station.decision?.version ?? 0,
          fingerprint: data.inspection.fingerprint, note: station.title + '签认' };
        const response = await fetch('/api/batches/' + encodeURIComponent(context.id) +
          '/signoff/' + station.station, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message);
        if (context.current()) context.refresh();
      } catch (error) {
        if (context.current()) signNote.textContent = error.message;
      } finally {
        sign.disabled = false;
      }
    });
    if (!canSign) sign.disabled = true;
    return panel(station.title, label(station.status),
      el('p', {}, station.decision
        ? '已签认 v' + station.decision.version + ' · ' + station.decision.timestamp
        : '尚未签认，当前范围 ' + station.items.length + ' 项'),
      table(['部件', '批号', '项目', '结果', '签认时报告', '现报告', '变动'], rows),
      canSign ? el('div', {}, sign, signNote)
        : station.status === 'signed' ? el('p', {}, '当前报告与已签认材料一致，无需重办。')
          : el('p', { class: 'problem' }, '本岗位范围尚有不合格或缺少报告，须先补齐。'));
  });
  return el('div', {}, panel('两岗位签认与复核',
    el('p', {}, data.coverage.complete
      ? '两岗位已在当前报告上全部签认，主管可办结。'
      : data.coverage.lapsed.length
        ? '有岗位的旧签认因报告变动失效：' + data.coverage.lapsed.map(item => item.title).join('、') + '。'
        : '仍缺岗位签认。'),
    el('div', { class: 'signals' }, cards)));
}

function decisionForm(context, data) {
  const eligible = data.inspection.result === 'passed' && data.coverage.complete;
  const outcome = select('处置结果', [
    { value: 'released', label: '正式放行' },
    { value: 'held', label: '暂扣' },
  ], eligible ? 'released' : 'held');
  if (!eligible) outcome.options[0].disabled = true;
  const submitOutcome = () => (!eligible ? 'held' : outcome.value);
  const note = el('textarea', { 'aria-label': '处置说明', rows: 3, maxlength: 240 });
  const output = errorBox();
  const send = submit('签发处置单', output, () => [
    '/api/batches/' + encodeURIComponent(context.id) + '/decision',
    { actor: 'han', expectedVersion: data.release.decision?.version ?? 0,
      fingerprint: data.inspection.fingerprint, outcome: submitOutcome(), note: note.value },
    () => context.current() && context.refresh(),
  ]);
  return panel('主管处置', el('p', {}, '韩工 · 放行主管'),
    field('本次结果', outcome), field('说明', note), send, output);
}

function reportDetails(context, item) {
  const output = el('div', { class: 'history-detail' });
  const show = button('报告历史', async () => {
    show.disabled = true;
    try {
      const { showReportHistory } = await import('./report-history.js');
      if (context.current()) await showReportHistory(context, item, output);
    } finally {
      show.disabled = false;
    }
  });
  return el('div', {}, show, output);
}

function componentResults(context, quality) {
  const rows = quality.sections.map(section => [
    section.role, section.lot, label(section.result),
    section.passed + ' / ' + section.total,
    section.blockedBy.length ? el('ul', {}, section.blockedBy.map(item =>
      el('li', {}, item.title + ' · ', label(item.result)))) : '—',
    section.role === 'finished' ? '成衣检验' : action('追查物料', 'trace', section.lot, context),
  ]);
  return panel('部件检验覆盖', el('p', {}, quality.style + ' · ' + quality.age + ' 个月 · ' +
    quality.passed + ' / ' + quality.total + ' 项通过'),
    table(['部件', '批号', '检验情况', '完成数', '待办', '来源'], rows));
}

function reports(context, inspection) {
  const rows = inspection.items.map(item => [
    item.role, item.lot, item.title, label(item.result),
    item.report ? item.report.document + ' v' + item.report.revision : '待收录',
    item.report ? item.report.value + ' ' + item.report.unit : '—',
    el('div', {},
      action(item.report ? '收录更正' : '收录报告', 'report', context.id + ':' + item.role + ':' + item.code, context),
      reportDetails(context, item)),
  ]);
  return panel('应检与实测', table(['部件', '批号', '项目', '结果', '报告', '测量', '查看'], rows));
}

function history(context, batch) {
  const records = batch.decisions.slice().reverse();
  const rows = records.map(decision => [
    'v' + decision.version, label(decision.outcome), decision.timestamp, decision.note,
    el('a', { href: '/api/batches/' + encodeURIComponent(batch.id) + '/certificate?version=' + decision.version + '&download=1' }, '凭证 JSON'),
    button('查看', async () => {
      const { showDecision } = await import('./report-history.js');
      if (context.current()) await showDecision(context, decision.version, comparison);
    }),
  ]);
  const comparison = el('div', { class: 'comparison' });
  const compare = button('对照最新两版', async () => {
    const { showComparison } = await import('./report-history.js');
    if (context.current()) await showComparison(context, records[1].version, records[0].version, comparison);
  });
  compare.disabled = records.length < 2;
  return panel('正式处置档案',
    records.length ? table(['版次', '结果', '时间', '说明', '下载', '详情'], rows) : el('p', {}, '尚未签发'),
    compare, comparison);
}

export async function render(context) {
  const data = await request('/api/batches/' + encodeURIComponent(context.id));
  if (!context.current()) return;
  const { batch, inventory, inspection, release, coverage } = data;
  context.root.replaceChildren(
    el('div', { class: 'page-title' }, el('h2', {}, '检验 ' + batch.id),
      action('返回总览', 'queue', '', context), action('库存', 'stock', batch.id, context)),
    details('当前处置', [
      ['检验', label(inspection.result)], ['处置', label(release.status)],
      ['在库数量', inventory.remaining], ['可出库数量', inventory.available],
    ]),
    componentResults(context, data.quality),
    reports(context, inspection),
    signoffPanel(context, data),
    decisionForm(context, data),
    history(context, batch),
  );
}

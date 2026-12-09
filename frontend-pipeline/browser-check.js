import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDesk } from '../launch.js';
import { browserProcess, instrument } from './measure.js';
import { bundle } from './bundle.js';

const BUDGET = 10 * 1024;

function postPanel(page, title) {
  return page.locator('.signals .panel').filter({ hasText: title });
}

async function signPost(page, ready, title, version) {
  await postPanel(page, title).getByRole('button', { name: /岗位签认|重新签认/ }).click();
  await postPanel(page, title).getByText(new RegExp('已签认 v' + version + ' · ')).waitFor();
  await ready('inspection');
}

async function release(page, ready, note, version) {
  await page.getByRole('textbox', { name: '处置说明' }).fill(note);
  await page.getByRole('button', { name: '签发处置单' }).click();
  await page.locator('.panel').filter({ hasText: '正式处置档案' })
    .getByText('v' + version, { exact: true }).waitFor();
  await ready('inspection');
}

async function ship(page, ready, reference, quantity) {
  await page.getByRole('textbox', { name: '交接单' }).fill(reference);
  await page.getByRole('textbox', { name: '交接方' }).fill('模拟验收门店');
  await page.getByRole('spinbutton', { name: '出库数量' }).fill(String(quantity));
  await page.getByRole('button', { name: '确认出库' }).click();
  await page.getByText(reference, { exact: true }).waitFor();
  await ready('stock');
}

async function journey(browser, mode, change, folder, dist) {
  const station = await openDesk({ port: 0, file: join(folder, mode + '-' + change + '.json'), dist,
    clock: () => '2026-12-09T02:00:00.000Z' });
  const monitor = await instrument(browser);
  const { page, ready, measure } = monitor;
  const phases = {};
  const chemical = change === 'chemical';
  const changedTitle = chemical ? '化学质量岗' : '结构质量岗';
  const keptTitle = chemical ? '结构质量岗' : '化学质量岗';
  const changedCode = chemical ? 'metals' : 'pull';
  const changedValue = chemical ? '1' : '46';
  try {
    // Default mobile entry: from first paint until a batch number is selectable.
    await page.goto(station.origin + '/?mode=' + mode);
    await ready('queue');
    assert.equal(await page.locator('tbody tr').count(), 3);
    assert.ok((await page.getByRole('link', { name: 'G-101', exact: true }).count()) === 1);
    phases.queue = await measure();
    if (mode === 'default') {
      assert.ok(phases.queue.scriptBytes <= BUDGET,
        '普通入口到批号可选累计脚本须不超过 10 KiB');
    }
    assert.equal(phases.queue.viewportOverflow, false);

    await page.getByRole('link', { name: 'G-101', exact: true }).click();
    await ready('inspection');
    phases.inspection = await measure();
    assert.equal(await page.locator('.summary .passed').count(), 1);

    // Ordinary single-post history stays queryable before the other post acts.
    const historyRow = page.locator('tbody tr').filter({ hasText: 'CT-21' })
      .filter({ hasText: '重金属' }).filter({ hasText: 'shell' });
    await historyRow.getByRole('button', { name: '报告历史' }).click();
    await historyRow.locator('.history-detail table').waitFor();
    assert.match(await historyRow.locator('.history-detail').innerText(), /LAB-CT-21-metals\t1\t0/);

    // One post signs first; the other stays open until its own scope is reviewed.
    await signPost(page, ready, changedTitle, 1);
    assert.match(await postPanel(page, keptTitle).innerText(), /尚未签认/);
    assert.match(await postPanel(page, changedTitle).innerText(), /已签认 v1/);
    phases.singlePost = await measure();

    await signPost(page, ready, keptTitle, 1);
    await release(page, ready, '两岗签认后放行', 1);
    await page.getByRole('link', { name: '库存', exact: true }).click();
    await ready('stock');
    await ship(page, ready, 'SH-01', 20);
    phases.stock = await measure();
    assert.match(await page.locator('tbody').innerText(), /化学 v1[\s\S]*结构 v1/);

    // Change only one post's report through the ordinary inspection entry.
    await page.getByRole('link', { name: '返回检验' }).click();
    await ready('inspection');
    const codeTitle = changedCode === 'metals' ? '重金属' : '附件拉力';
    const row = changedCode === 'metals'
      ? page.locator('tbody tr').filter({ hasText: '重金属' }).filter({ hasText: 'shell' })
      : page.locator('tbody tr').filter({ hasText: codeTitle }).filter({ hasText: 'finished' });
    await row.first().getByRole('link', { name: '收录更正' }).click();
    await ready('report');
    await page.getByRole('spinbutton', { name: '实测值' }).fill(changedValue);
    await page.getByRole('textbox', { name: '检验说明' }).fill('模拟' + changedTitle + '报告新版');
    await page.getByRole('button', { name: '收录报告' }).click();
    await page.getByText(/已收录 · 涉及/).waitFor();
    await page.getByRole('link', { name: '返回检验' }).click();
    await ready('inspection');
    assert.equal(await page.locator('.summary .recheck').count(), 1);
    const changedPanel = await postPanel(page, changedTitle).innerText();
    assert.match(changedPanel, /待重新核验/);
    assert.match(changedPanel, new RegExp('原 v1 → 现 v2'));
    assert.match(await postPanel(page, keptTitle).innerText(), /已签认 v1/);

    // The post whose report did not change needs no extra handling; only the other re-signs.
    await signPost(page, ready, changedTitle, 2);
    await release(page, ready, '仅' + changedTitle + '重签后放行', 2);
    await page.getByRole('button', { name: '对照最新两版' }).click();
    await page.getByRole('heading', { name: '处置 v1 → v2' }).waitFor();
    const comparison = await page.locator('.comparison').innerText();
    const changedLine = comparison.split('\n').find(line => line.includes(changedTitle));
    const keptLine = comparison.split('\n').find(line => line.includes(keptTitle));
    assert.match(changedLine, /1\t2\t换了签认版次/);
    assert.match(keptLine, /1\t1\t沿用原签认/);
    phases.history = await measure();

    // The untouched post's history is still reachable from the ordinary inspection entry.
    const keptRow = page.locator('tbody tr').filter({ hasText: keptTitle === '化学质量岗' ? 'softener' : 'shrink' });
    await keptRow.getByRole('button', { name: '报告历史' }).click();
    await keptRow.locator('.history-detail table').waitFor();
    phases.singleHistory = await measure();

    // The earlier release certificate still resolves its original reports and post records.
    await page.getByRole('button', { name: '查看' }).last().click();
    await page.getByRole('heading', { name: '处置 v1', exact: true }).waitFor();
    await page.getByText('原签认可查').first().waitFor();
    const archive = await page.locator('.comparison').innerText();
    assert.match(archive, /处置 v1/);
    assert.match(archive, /化学质量岗[\s\S]*结构质量岗/);
    assert.match(archive, /原签认可查/);

    await page.getByRole('link', { name: '库存', exact: true }).click();
    await ready('stock');
    await ship(page, ready, 'SH-02', 15);
    const renewed = await page.locator('tbody').innerText();
    assert.match(renewed, /SH-01[\s\S]*化学 v1[\s\S]*结构 v1/);
    assert.match(renewed, new RegExp('SH-02[\\s\\S]*' + changedTitle + ' v1→v2（' + changedCode + '）'));
    assert.match(renewed, /SH-01[\s\S]*—/);

    await page.getByRole('link', { name: '总览', exact: true }).click();
    await ready('queue');
    await page.getByRole('textbox', { name: '物料批号' }).fill('CT-21');
    await page.getByRole('button', { name: '追查' }).click();
    await ready('trace');
    await page.getByText('SH-01', { exact: true }).waitFor();
    phases.trace = await measure();
    const result = await page.evaluate(async () => {
      const read = async path => (await fetch(path)).json();
      const [first, current, trace, dashboard] = await Promise.all([
        read('/api/batches/G-101/certificate?version=1'),
        read('/api/batches/G-101'), read('/api/trace/CT-21'), read('/api/dashboard'),
      ]);
      return {
        certificate: first, current: current.release.status, available: current.inventory.available,
        trace: trace.totals, dashboard,
      };
    });
    assert.equal(result.certificate.outcome, 'released');
    assert.equal(result.current, 'released');
    assert.ok(result.available > 0);
    assert.equal(result.trace.shipped, 35);
    assert.equal(monitor.errors.length, 0);
    return { mode, change, phases, result };
  } finally {
    await monitor.context.close();
    await new Promise(resolve => station.service.close(resolve));
  }
}

const temp = await mkdtemp(join(tmpdir(), 'quality-chromium-'));
let browser;
try {
  const dist = join(temp, 'dist');
  await bundle(dist);
  browser = await browserProcess();
  const chemical = await journey(browser, 'default', 'chemical', temp, dist);
  const structural = await journey(browser, 'default', 'structural', temp, dist);
  const chemicalFull = await journey(browser, 'full', 'chemical', temp, dist);
  const structuralFull = await journey(browser, 'full', 'structural', temp, dist);
  assert.deepEqual(chemical.result, chemicalFull.result);
  assert.deepEqual(structural.result, structuralFull.result);
  assert.ok(chemical.phases.queue.scriptBytes < chemicalFull.phases.queue.scriptBytes * 0.6,
    '首屏脚本须显著少于完整构建');
  assert.ok(structural.phases.queue.scriptBytes <= BUDGET, '冷缓存普通入口脚本上限 10 KiB');
  assert.ok(chemical.phases.queue.scriptBytes <= BUDGET, '冷缓存普通入口脚本上限 10 KiB');
  for (const run of [chemical, structural, chemicalFull, structuralFull]) {
    for (const phase of Object.values(run.phases)) {
      assert.equal(phase.viewportOverflow, false);
      assert.ok(phase.scriptBytes > 0);
    }
  }
  console.log(JSON.stringify({
    browser: browser.version(), viewport: 400, downloadBytesPerSec: 81920,
    budgetBytes: BUDGET,
    chemical: chemical.phases, structural: structural.phases,
    fullChemical: chemicalFull.phases,
    outcome: {
      chemical: chemical.result, structural: structural.result,
      chemicalModeEntry: chemical.phases.queue.scriptBytes,
      structuralModeEntry: structural.phases.queue.scriptBytes,
    },
  }, null, 2));
} finally {
  if (browser) await browser.close();
  await rm(temp, { recursive: true, force: true });
}

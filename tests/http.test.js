import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bundle } from '../frontend-pipeline/bundle.js';
import { openDesk } from '../launch.js';
import { makeReport } from '../plant/demo.js';

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'quality-http-'));
  const dist = join(folder, 'dist');
  const manifest = await bundle(dist);
  const station = await openDesk({ dist, port: 0, file: join(folder, 'desk.json') });
  t.after(async () => {
    await new Promise(resolve => station.service.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const read = async path => {
    const response = await fetch(station.origin + path);
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const post = async (path, body) => {
    const response = await fetch(station.origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...station, read, post, manifest, dist };
}

test('真实 HTTP 校验隔离当前、旧版本和仓储办理', async t => {
  const { read, post } = await fixture(t);
  const overview = await read('/api/dashboard');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.batches.length, 3);
  assert.equal(overview.body.quantities.initial, 260);
  const detail = await read('/api/batches/G-101');
  const matrix = detail.body.inspection;
  for (const [station, actor] of [['chemical', 'qiu'], ['structural', 'luo']]) {
    const signed = await post('/api/batches/G-101/signoff/' + station, {
      actor, request: 'sign-' + station, expectedVersion: 0,
      fingerprint: matrix.fingerprint, note: '当前报告签认',
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.body.review.status, 'signed');
  }
  const form = {
    actor: 'han', request: 'approve', outcome: 'released',
    expectedVersion: 0, fingerprint: matrix.fingerprint, note: '确认模拟证据',
  };
  const released = await post('/api/batches/G-101/decision', form);
  assert.equal(released.status, 200);
  assert.equal(released.body.inventory.available, 120);
  const stock = (await read('/api/batches/G-101/stock')).body;
  const shipment = {
    actor: 'lin', request: 'ship', expectedRemaining: stock.remaining, decision: stock.decision,
    fingerprint: stock.fingerprint, reference: 'OUT-1', destination: '模拟仓', quantity: 30,
  };
  const sent = await post('/api/batches/G-101/ship', shipment);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.stock.remaining, 90);
  const certificate = await read('/api/batches/G-101/certificate?version=1&download=1');
  assert.match(certificate.headers.get('content-disposition'), /G-101-v1.json/);
  const changed = await post('/api/reports', { ...makeReport(matrix.items[0], 2, 20),
    actor: 'wei', request: 'correction' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.affected.length, 2);
  const current = (await read('/api/batches/G-101/stock')).body;
  assert.equal(current.release, 'recheck');
  assert.equal(current.available, 0);
  assert.deepEqual((await read('/api/batches/G-101/certificate?version=1')).body, certificate.body);
  const repeat = await post('/api/batches/G-101/ship', shipment);
  assert.equal(repeat.body.replayed, true);
  assert.deepEqual(repeat.body.move, sent.body.move);
  const fresh = await post('/api/batches/G-101/ship', { ...shipment, request: 'new', reference: 'OUT-2',
    expectedRemaining: current.remaining, fingerprint: current.fingerprint });
  assert.equal(fresh.status, 409);
  assert.equal(fresh.body.code, 'not-released');
  const trace = await read('/api/trace/CT-21');
  assert.equal(trace.body.totals.shipped, 30);
  assert.equal(trace.body.totals.available, 0);
});

test('HTTP 输入、缺失资源和重复编号给出明确可分辨的状态', async t => {
  const { read, post, origin } = await fixture(t);
  for (const [route, code] of [
    ['/api/batches/MISSING', 'batch'],
    ['/api/trace/FAKE', 'lot'],
    ['/api/other', 'route'],
    ['/api/batches/G-101/certificate?version=1', 'certificate'],
  ]) {
    const response = await read(route);
    assert.equal(response.status, 404);
    assert.equal(response.body.code, code);
  }
  const badVersion = await read('/api/batches/G-101/certificate?version=-2');
  assert.equal(badVersion.status, 400);
  assert.equal(badVersion.body.code, 'version');
  const forgedRole = await post('/api/reports', { actor: 'lin', request: 'test' });
  assert.equal(forgedRole.status, 403);
  assert.equal(forgedRole.body.code, 'role');
  const broken = await fetch(origin + '/api/reports', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: '{"actor":' });
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).code, 'json');
  const text = await fetch(origin + '/api/reports', { method: 'POST', body: 'text' });
  assert.equal(text.status, 415);
  const duplicate = await post('/api/batches', {
    actor: 'lin', request: 'duplicate', id: 'G-101', style: 'romper',
    manufactured: '2026-12-08', quantity: 1, parts: [],
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'batch-exists');
  assert.equal((await read('/api/dashboard')).body.revision, 0);
});

test('实际构建资源的分包入口、响应类型和字节长度相符', async t => {
  const { origin, manifest, dist } = await fixture(t);
  assert.notEqual(manifest.default, manifest.full);
  const defaultHTML = await (await fetch(origin)).text();
  const fullHTML = await (await fetch(origin + '/?mode=full')).text();
  assert.ok(defaultHTML.includes(manifest.default));
  assert.ok(fullHTML.includes(manifest.full));
  assert.ok(defaultHTML.includes('合成'));
  const entry = manifest.chunks.find(chunk => chunk.file === manifest.default);
  assert.ok(entry.dynamic.length >= 4);
  const full = manifest.chunks.find(chunk => chunk.file === manifest.full);
  assert.equal(full.dynamic.length, 0);
  assert.ok(entry.bytes < full.bytes / 2);
  for (const row of manifest.chunks) {
    const response = await fetch(origin + '/assets/' + row.file);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.match(response.headers.get('cache-control'), /immutable/);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length, row.bytes);
    assert.deepEqual(body, await readFile(join(dist, row.file)));
  }
  const css = await fetch(origin + '/assets/' + manifest.css);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const missing = await fetch(origin + '/assets/unknown.js');
  assert.equal(missing.status, 404);
});

test('岗位签认、部分重签与过期签认出库由 HTTP 明确区分', async t => {
  const { read, post } = await fixture(t);
  const detail = (await read('/api/batches/G-101')).body;
  const sign = (station, actor, overrides = {}) => post('/api/batches/G-101/signoff/' + station, {
    actor, request: 'http-sign-' + station,
    expectedVersion: 0, fingerprint: detail.inspection.fingerprint, note: '模拟签认', ...overrides,
  });
  const first = await sign('chemical', 'qiu');
  assert.equal(first.status, 200);
  assert.equal(first.body.review.status, 'signed');
  assert.equal(first.body.coverage.complete, false);
  const forged = await sign('chemical', 'luo');
  assert.equal(forged.status, 403);
  assert.equal(forged.body.code, 'role');
  assert.equal((await sign('chemical', 'qiu', { request: 'http-sign-retry', expectedVersion: 1 }))
    .body.code, 'same-signoff');
  assert.equal((await post('/api/batches/G-101/signoff/unknown', {
    actor: 'qiu', request: 'unknown-post', expectedVersion: 0, fingerprint: detail.inspection.fingerprint,
  })).body.code, 'station');

  const structural = await sign('structural', 'luo');
  assert.equal(structural.body.coverage.complete, true);
  const decision = await post('/api/batches/G-101/decision', {
    actor: 'han', request: 'both-signed', outcome: 'released', expectedVersion: 0,
    fingerprint: detail.inspection.fingerprint, note: '两岗签认',
  });
  assert.equal(decision.status, 200);
  assert.deepEqual(decision.body.decision.approvals.chemical.version, 1);

  const item = detail.inspection.items.find(row => row.code === 'metals' && row.lot === 'CT-21');
  await post('/api/reports', { ...makeReport(item, 2, 1), actor: 'wei', request: 'chemical-v2' });
  const changed = (await read('/api/batches/G-101')).body;
  assert.deepEqual(changed.coverage.stations.map(row => [row.station, row.status]),
    [['chemical', 'recheck'], ['structural', 'signed']]);
  assert.equal(changed.coverage.lapsed[0].invalidated[0].code, 'metals');
  const signOff = await post('/api/batches/G-101/signoff/chemical', {
    actor: 'qiu', request: 'http-sign-again', expectedVersion: 1,
    fingerprint: changed.inspection.fingerprint, note: '化学新版重签',
  });
  assert.equal(signOff.status, 200);
  assert.equal(signOff.body.signoff.version, 2);
  const renewed = await post('/api/batches/G-101/decision', {
    actor: 'han', request: 'renew', outcome: 'released', expectedVersion: 1,
    fingerprint: changed.inspection.fingerprint, note: '化学重签后放行',
  });
  assert.equal(renewed.status, 200);
  assert.deepEqual(renewed.body.decision.approvals.structural.version, 1);
  assert.deepEqual(renewed.body.decision.approvals.chemical.version, 2);
  const compare = (await read('/api/batches/G-101/compare?before=1&after=2')).body;
  assert.deepEqual(compare.approvals.map(row => [row.station, row.earlier, row.later, row.changed]),
    [['chemical', 1, 2, true], ['structural', 1, 1, false]]);
  const certificate = (await read('/api/batches/G-101/certificate?version=1')).body;
  assert.deepEqual(certificate.stations.map(row => [row.station, row.version, row.valid]),
    [['chemical', 1, true], ['structural', 1, true]]);
});

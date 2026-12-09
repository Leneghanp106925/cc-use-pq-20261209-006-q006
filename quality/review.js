import { createHash } from 'node:crypto';
import {
  obligations, getCheck, stationKeys, stationTitles, resolveStation, ensure, amount, text,
} from './catalog.js';
import { currentReport, locateReport, reportReference, resultOf } from './reports.js';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function referenceOf(items) {
  return items.map(item => ({
    role: item.role, target: item.target, lot: item.lot, code: item.code,
    report: reportReference(item.report),
  }));
}

export function inspectEvidence(data, batch) {
  const requirements = obligations(batch);
  const items = requirements.map(need => {
    const report = currentReport(data, need);
    const result = report ? resultOf(report) : 'missing';
    return { ...need, station: getCheck(need.code).station, title: getCheck(need.code).title,
      result, report: report ? structuredClone(report) : null };
  });
  const failed = items.filter(item => item.result === 'failed');
  const missing = items.filter(item => item.result === 'missing');
  return {
    batch: batch.id, fingerprint: digest(referenceOf(items)), items,
    failed: failed.length, missing: missing.length,
    result: failed.length ? 'failed' : missing.length ? 'incomplete' : 'passed',
  };
}

export function stationItems(inspection, station) {
  return inspection.items.filter(item => item.station === station);
}

export function stationFingerprint(inspection, station) {
  return digest(referenceOf(stationItems(inspection, station)));
}

export function stationRecords(batch, station) {
  return batch.stations?.[station] ?? [];
}

export function latestSignoff(batch, station) {
  return stationRecords(batch, station).at(-1) ?? null;
}

function diffItems(previous, current) {
  const key = item => [item.role, item.target, item.lot, item.code].join('/');
  const changes = [];
  for (const now of current) {
    const before = previous.find(item => key(item) === key(now));
    if (!before || JSON.stringify(before.reference) !== JSON.stringify(now.reference)
      || before.result !== now.result) {
      changes.push({
        role: now.role, lot: now.lot, code: now.code, title: now.title,
        earlier: before?.reference?.revision ?? null, later: now.reference?.revision ?? null,
        priorResult: before?.result ?? 'absent', nextResult: now.result,
      });
    }
  }
  return changes;
}

export function stationReview(inspection, batch, station) {
  const title = stationTitles[station];
  const items = stationItems(inspection, station);
  const failed = items.some(item => item.result === 'failed');
  const missing = items.some(item => item.result === 'missing');
  const verdict = failed ? 'failed' : missing ? 'incomplete' : 'passed';
  const record = latestSignoff(batch, station);
  const current = items.map(item => ({
    role: item.role, target: item.target, lot: item.lot, code: item.code,
    title: item.title, result: item.result, reference: reportReference(item.report),
  }));
  const invalidated = record ? diffItems(record.items, current) : [];
  if (!record) {
    return { station, title, verdict, status: verdict === 'passed' ? 'unsigned' : verdict,
      eligible: false, decision: null, invalidated: [], items: current };
  }
  if (invalidated.length) {
    return { station, title, verdict, status: 'recheck', eligible: false,
      decision: record, invalidated, items: current };
  }
  return {
    station, title, verdict, status: verdict === 'passed' ? 'signed' : verdict,
    eligible: verdict === 'passed', decision: record, invalidated: [], items: current,
  };
}

export function coverage(inspection, batch) {
  const stations = stationKeys.map(station => stationReview(inspection, batch, station));
  return {
    stations,
    complete: stations.every(item => item.status === 'signed'),
    lapsed: stations.filter(item => item.status === 'recheck'),
  };
}

export function signStation(data, batch, fields, time) {
  const station = resolveStation(fields.station);
  const inspection = inspectEvidence(data, batch);
  ensure(fields.fingerprint === inspection.fingerprint, 'evidence-changed',
    '检测报告已变动，请重新查看', 409, { fingerprint: inspection.fingerprint });
  ensure(stationReview(inspection, batch, station).verdict === 'passed', 'station-scope',
    '本岗位范围仍有不合格或缺少报告，不能签认', 409,
    { items: stationItems(inspection, station).filter(item => item.result !== 'passed')
      .map(item => ({ code: item.code, lot: item.lot, result: item.result })) });
  const records = stationRecords(batch, station);
  const latest = records.at(-1) ?? null;
  const expectedVersion = amount(fields.expectedVersion, '岗位签认单编号', 0, 10000);
  ensure((latest?.version ?? 0) === expectedVersion, 'signoff-changed', '岗位签认已有新版', 409);
  const fingerprint = stationFingerprint(inspection, station);
  ensure(!latest || latest.fingerprint !== fingerprint, 'same-signoff',
    '本岗位已在相同报告上签认', 409);
  const note = text(fields.note, '签认说明', 240);
  const items = stationItems(inspection, station).map(({ role, target, lot, code, result, report }) =>
    ({ role, target, lot, code, result, reference: reportReference(report) }));
  const signoff = {
    station, version: expectedVersion + 1, fingerprint, note, timestamp: time,
    actor: fields.signoff, items,
  };
  if (!batch.stations) batch.stations = {};
  if (!Array.isArray(batch.stations[station])) batch.stations[station] = [];
  batch.stations[station].push(signoff);
  return signoff;
}

export function lastDecision(batch) {
  return batch.decisions.at(-1) ?? null;
}

export function releaseStatus(data, batch, inspection = inspectEvidence(data, batch)) {
  const decision = lastDecision(batch);
  const covered = coverage(inspection, batch);
  if (!decision) return { status: 'unreviewed', decision, eligible: false, coverage: covered };
  if (decision.outcome === 'held') {
    return { status: 'held', decision, eligible: false, coverage: covered };
  }
  if (decision.fingerprint !== inspection.fingerprint) {
    return { status: 'recheck', decision, eligible: false, coverage: covered };
  }
  if (!decision.approvals) {
    // Earlier releases carried a single supervisor sign-off; they stay verifiable
    // against the report set they froze, but any new report forces a recheck.
    return { status: 'released', decision, eligible: inspection.result === 'passed', coverage: covered };
  }
  if (!covered.complete) {
    return { status: 'recheck', decision, eligible: false, coverage: covered };
  }
  return { status: 'released', decision, eligible: inspection.result === 'passed', coverage: covered };
}

export function registerDecision(data, batch, fields, time) {
  const expectedVersion = amount(fields.expectedVersion, '当前处置单编号', 0, 10000);
  const latest = lastDecision(batch);
  ensure((latest?.version ?? 0) === expectedVersion, 'decision-changed', '处置单已有新版', 409);
  const inspection = inspectEvidence(data, batch);
  ensure(fields.fingerprint === inspection.fingerprint, 'evidence-changed',
    '检测报告已变动，请重新查看', 409, { fingerprint: inspection.fingerprint });
  ensure(['released', 'held'].includes(fields.outcome), 'outcome', '处置类别不合法');
  const note = text(fields.note, '处置说明', 240);
  const inspected = coverage(inspection, batch);
  if (fields.outcome === 'released') {
    ensure(inspection.result === 'passed', 'not-passed', '仍有未完成或不合格项目，不能签发放行',
      409, { failed: inspection.failed, missing: inspection.missing });
    ensure(inspected.complete, 'coverage', '两岗位未在当前报告上全部签认，不能签发放行',
      409, { stations: inspected.stations.map(item => ({ station: item.station, status: item.status })) });
  }
  ensure(!latest || latest.fingerprint !== inspection.fingerprint || latest.outcome !== fields.outcome,
    'same-decision', '该批相同依据已有正式处置', 409);
  const approvals = Object.fromEntries(stationKeys.map(station => {
    const signoff = latestSignoff(batch, station);
    return [station, signoff ? { version: signoff.version, fingerprint: signoff.fingerprint } : null];
  }));
  const decision = {
    version: expectedVersion + 1, outcome: fields.outcome, actor: fields.actor,
    timestamp: time, note, fingerprint: inspection.fingerprint,
    style: batch.style, quantity: batch.quantity, parts: structuredClone(batch.parts),
    approvals,
    requirements: inspection.items.map(({ role, target, lot, code, result, report }) => ({
      role, target, lot, code, result, reference: reportReference(report),
    })),
  };
  batch.decisions.push(decision);
  return decision;
}

export function certificate(data, batch, version) {
  const decision = batch.decisions.find(item => item.version === version);
  ensure(decision, 'certificate', '处置凭证不存在', 404);
  const evidence = decision.requirements.map(item => ({
    ...item, report: item.reference ? locateReport(data, item.reference) : null,
  }));
  const stations = stationKeys.map(station => {
    const basis = decision.approvals?.[station];
    const signoff = basis ? stationRecords(batch, station).find(row => row.version === basis.version) : null;
    return {
      station, title: stationTitles[station], version: basis?.version ?? null,
      fingerprint: basis?.fingerprint ?? null, valid: Boolean(signoff && basis?.fingerprint === signoff.fingerprint),
      items: signoff?.items ?? [],
    };
  });
  return {
    batch: batch.id, manufactured: batch.manufactured, ...decision, evidence, stations,
  };
}

export function compareDecision(data, batch, before, after) {
  const left = certificate(data, batch, before);
  const right = certificate(data, batch, after);
  const key = item => [item.role, item.target, item.lot, item.code].join('/');
  const changes = [];
  for (const current of right.evidence) {
    const old = left.evidence.find(item => key(item) === key(current));
    if (JSON.stringify(old.reference) !== JSON.stringify(current.reference) || old.result !== current.result) {
      changes.push({
        role: current.role, lot: current.lot, code: current.code,
        earlier: old.report?.revision ?? null, later: current.report?.revision ?? null,
        priorResult: old.result, nextResult: current.result,
        earlierValue: old.report?.value ?? null, laterValue: current.report?.value ?? null,
      });
    }
  }
  const approvals = stationKeys.map(station => {
    const earlier = left.stations.find(item => item.station === station);
    const later = right.stations.find(item => item.station === station);
    return {
      station, title: stationTitles[station],
      earlier: earlier?.version ?? null, later: later?.version ?? null,
      changed: earlier?.version !== later?.version,
    };
  });
  return { batch: batch.id, before, after, previous: left.outcome, current: right.outcome,
    changes, approvals };
}

export function approvalLapse(inspection, batch) {
  return stationKeys.map(station => stationReview(inspection, batch, station))
    .filter(item => item.status === 'recheck' && item.decision)
    .map(item => ({ station: item.station, title: item.title,
      version: item.decision.version, items: item.invalidated }));
}

export function renewedApprovals(batch, decision) {
  const prior = batch.decisions.slice(0, -1).reverse()
    .find(item => item.outcome === 'released' && item.approvals);
  if (!prior || !decision.approvals) return [];
  return stationKeys.flatMap(station => {
    const now = decision.approvals[station];
    const then = prior.approvals[station];
    if (!now || !then || now.version === then.version) return [];
    const before = stationRecords(batch, station).find(record => record.version === then.version);
    const after = stationRecords(batch, station).find(record => record.version === now.version);
    if (!before || !after) return [];
    const changes = diffItems(before.items, after.items);
    if (!changes.length) return [];
    return [{
      station, title: stationTitles[station], from: then.version, to: now.version,
      codes: changes.map(item => item.code), items: changes,
    }];
  });
}

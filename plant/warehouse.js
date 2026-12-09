import { ensure, amount, identifier, text, stationKeys } from '../quality/catalog.js';
import {
  inspectEvidence, releaseStatus, latestSignoff, renewedApprovals, approvalLapse,
} from '../quality/review.js';

export function stock(batch) {
  const shipped = batch.movements.reduce((sum, move) => sum + move.quantity, 0);
  return { initial: batch.quantity, shipped, remaining: batch.quantity - shipped };
}

export function dispatch(data, batch, body, timestamp) {
  const quantity = amount(body.quantity, '出库数量');
  const expected = amount(body.expectedRemaining, '可用库存', 0);
  const destination = text(body.destination, '交接方', 100);
  const reference = identifier(body.reference, '交接单');
  ensure(!Object.values(data.batches).some(lot => lot.movements.some(move => move.reference === reference)),
    'duplicate-shipment', '交接单已用于出货', 409);
  const current = stock(batch);
  ensure(expected === current.remaining, 'stock-changed', '库存已变动，请重新查看',
    409, current);
  ensure(quantity <= current.remaining, 'insufficient', '库存不足', 409, current);
  const inspection = inspectEvidence(data, batch);
  const release = releaseStatus(data, batch, inspection);
  ensure(release.eligible, 'not-released', '当前证据或处置不允许出库', 409, { status: release.status });
  const signoffs = Object.fromEntries(stationKeys.map(station => {
    const signoff = latestSignoff(batch, station);
    return [station, signoff ? { version: signoff.version, fingerprint: signoff.fingerprint } : null];
  }));
  const stale = approvalLapse(inspection, batch);
  ensure(!stale.length, 'approval-expired', '岗位旧签认已失效，须重新签认并由主管办结',
    409, { stations: stale.map(item => ({ station: item.station, version: item.version })) });
  ensure(body.decision === release.decision.version && body.fingerprint === inspection.fingerprint,
    'release-moved', '当前放行凭证已变动', 409);
  const move = {
    reference, destination, quantity, timestamp, actor: body.actor,
    decision: release.decision.version, fingerprint: inspection.fingerprint, approvals: signoffs,
    renewed: renewedApprovals(batch, release.decision),
  };
  batch.movements.push(move);
  return { batch: batch.id, move, stock: stock(batch) };
}

export function shippingHistory(batch) {
  return batch.movements.slice().reverse();
}

export function inventorySnapshot(data, batch) {
  const inspection = inspectEvidence(data, batch);
  const review = releaseStatus(data, batch, inspection);
  const quantities = stock(batch);
  return {
    batch: batch.id, ...quantities, decision: review.decision?.version ?? 0,
    release: review.status, fingerprint: inspection.fingerprint,
    available: review.eligible ? quantities.remaining : 0,
    lapsed: approvalLapse(inspection, batch).map(item => ({
      station: item.station, title: item.title, version: item.version,
      codes: item.items.map(row => row.code),
    })),
    shipments: shippingHistory(batch),
  };
}

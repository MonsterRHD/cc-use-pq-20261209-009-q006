import { count, customers, date, demand, from, note, parks, roles, sum } from '../meters/rules.js';
import { readingOf } from '../meters/readings.js';
import { latestByAccount, lotsFor, revocationOf, revokedHourSet } from './purchase.js';

function normalizeHours(value) {
  demand(Array.isArray(value) && value.length > 0, 'revocation-hours', '请至少选择一个失效小时');
  const hours = [...new Set(value.map(hour => count(hour, '失效小时', 0, 23)))];
  return hours.sort((a, b) => a - b);
}

// 登记供应方对某张采购凭证若干小时的资格撤销；补充说明只能缩小当前范围。
export function registerRevocation(data, input, at) {
  const lot = from(data.lots, input.lot, '采购凭证');
  from(parks, lot.park, '园区');
  date(input.day);
  demand(lot.day === input.day, 'revocation-day', '撤销登记的服务日与采购凭证不一致');
  const hours = normalizeHours(input.hours);
  const reason = note(input.note, '撤销说明', 240);
  demand(typeof input.actor === 'string' && Object.hasOwn(roles, input.actor) && roles[input.actor] === 'purchase',
    'role', '此岗位不能办理', 403);

  let record = revocationOf(data, lot.id);
  if (!record) {
    record = { id: lot.id, lot: lot.id, park: lot.park, day: lot.day, revisions: [] };
    data.revocations[lot.id] = record;
  }
  const previous = record.revisions.at(-1);
  let outcome = 'created';
  if (previous) {
    const current = new Set(previous.hours);
    demand(hours.every(hour => current.has(hour)), 'revocation-scope',
      '补充说明只能在已登记的失效小时内缩小撤销范围');
    outcome = hours.length < previous.hours.length ? 'narrowed' : 'restated';
  }
  const revision = { version: record.revisions.length + 1, hours, note: reason, actor: input.actor, at };
  record.revisions.push(revision);
  return { ...record, outcome, revision };
}

// 一张（任意版本的）正式凭证冻结份额中，与当前失效小时真正相交的部分。
export function packetRevocation(data, packet) {
  const hours = [];
  let kwh = 0;
  for (const portion of packet.allocations ?? []) {
    if (!revokedHourSet(data, portion.lot).has(portion.hour)) continue;
    hours.push({ lot: portion.lot, kind: portion.kind, hour: portion.hour, kwh: portion.kwh });
    kwh += portion.kwh;
  }
  return { affected: hours.length > 0, kwh, hours };
}

// 园区/服务日内当前仍是最新正式凭证、且确实引用了失效小时的客户凭证。
export function affectedCertificates(data, park, day, lotId = null) {
  from(parks, park, '园区');
  date(day);
  const rows = [];
  for (const packet of latestByAccount(data, day)) {
    const customer = customers[packet.account];
    if (!customer || customer.park !== park || packet.status !== 'issued') continue;
    const impact = packetRevocation(data, packet);
    if (!impact.affected) continue;
    if (lotId && !impact.hours.some(row => row.lot === lotId)) continue;
    const currentReading = readingOf(data, packet.account, day);
    rows.push({
      account: packet.account,
      title: customer.title,
      park,
      day,
      version: packet.version,
      at: packet.at,
      actor: packet.actor,
      readingRevision: packet.reading.revision,
      currentReadingRevision: currentReading?.revision ?? null,
      meterReview: !currentReading || currentReading.revision !== packet.reading.revision,
      covered: packet.covered,
      affectedKwh: impact.kwh,
      affectedHours: impact.hours,
      lots: [...new Set(impact.hours.map(row => row.lot))],
    });
  }
  return rows.sort((a, b) => a.account.localeCompare(b.account));
}

function caseSummary(data, lot) {
  const record = revocationOf(data, lot.id);
  const current = record.revisions.at(-1);
  const impact = affectedCertificates(data, lot.park, lot.day, lot.id);
  return {
    id: record.id,
    lot: lot.id,
    park: lot.park,
    day: lot.day,
    kind: lot.kind,
    supplier: lot.supplier,
    purchased: sum(lot.amount),
    version: current.version,
    hours: current.hours,
    note: current.note,
    actor: current.actor,
    at: current.at,
    revisions: record.revisions.map(revision => ({ ...revision, hours: revision.hours.slice() })),
    affectedCount: impact.length,
    affectedKwh: sum(impact.map(row => row.affectedKwh)),
  };
}

export function revocationBoard(data, park, day) {
  from(parks, park, '园区');
  date(day);
  const cases = lotsFor(data, park, day)
    .filter(lot => revocationOf(data, lot.id))
    .map(lot => caseSummary(data, lot))
    .sort((a, b) => a.lot.localeCompare(b.lot));
  const affected = affectedCertificates(data, park, day);
  const pairs = new Set();
  for (const row of affected) {
    for (const hour of row.affectedHours) pairs.add(row.account + '/' + hour.lot + '/' + hour.hour);
  }
  return {
    park,
    day,
    cases,
    affected,
    totals: {
      cases: cases.length,
      certificates: affected.length,
      affectedKwh: sum(affected.map(row => row.affectedKwh)),
      affectedHours: pairs.size,
      revokedKwh: sum(cases.map(row => row.hours.reduce((total, hour) => {
        const lot = data.lots[row.lot];
        return total + (lot ? lot.amount[hour] : 0);
      }, 0))),
    },
  };
}

export function revocationDetail(data, lotId, day) {
  const lot = from(data.lots, lotId, '采购凭证');
  date(day);
  demand(lot.day === day, 'revocation-day', '撤销核查的服务日与采购凭证不一致');
  const record = revocationOf(data, lotId);
  return {
    lot,
    revocation: record ? {
      id: record.id,
      revisions: record.revisions.map(revision => ({ ...revision, hours: revision.hours.slice() })),
      current: { ...record.revisions.at(-1), hours: record.revisions.at(-1).hours.slice() },
    } : null,
    affected: affectedCertificates(data, lot.park, day, lotId),
  };
}

// 兼容不同入口命名的别名。
export const listRevocations = revocationBoard;
export const revocationImpact = affectedCertificates;

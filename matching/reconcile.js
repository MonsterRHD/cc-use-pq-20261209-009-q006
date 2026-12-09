import { customers, date, from, kinds, parks, sum } from '../meters/rules.js';
import { listReadings } from '../meters/readings.js';
import { latestByAccount, purchaseBalances } from './purchase.js';
import { packetRevocation } from './revocation.js';

function supplyRow(totals, lot, hour) {
  const purchased = lot.amount[hour];
  const available = lot.remain[hour];
  const occupied = (lot.occupied?.[hour] ?? 0) + (lot.affected?.[hour] ?? 0);
  const revoked = lot.revoked?.[hour] ?? 0;
  totals.purchased += purchased;
  totals.available += available;
  totals.covered += occupied;
  totals.revoked += revoked;
  const kindTotals = totals.byKind[lot.kind];
  kindTotals.purchased += purchased;
  kindTotals.available += available;
  kindTotals.covered += occupied;
  kindTotals.revoked += revoked;
}

function balanceHours(lots) {
  return Array.from({ length: 24 }, (_, hour) => {
    const byKind = Object.fromEntries(Object.keys(kinds).map(kind => [kind, {
      purchased: 0, covered: 0, available: 0, revoked: 0,
    }]));
    const totals = { hour, purchased: 0, covered: 0, available: 0, revoked: 0, byKind };
    for (const lot of lots) supplyRow(totals, lot, hour);
    return {
      hour,
      purchased: totals.purchased,
      available: totals.available,
      covered: totals.covered,
      revoked: totals.revoked,
      byKind,
    };
  });
}

function accountPosition(reading, packet, data) {
  if (!packet || packet.status === 'cancelled') {
    return {
      account: reading.account,
      currentReading: reading.revision,
      status: packet ? 'cancelled' : 'unissued',
      version: packet?.version ?? null,
      signedReading: null,
      occupied: 0,
      revocation: { affected: false, kwh: 0, hours: [] },
    };
  }
  return {
    account: packet.account,
    currentReading: reading.revision,
    status: reading.revision === packet.reading.revision ? 'current' : 'review',
    version: packet.version,
    signedReading: packet.reading.revision,
    occupied: packet.covered,
    revocation: packetRevocation(data, packet),
  };
}

export function reconcile(data, park, day) {
  from(parks, park, '园区');
  date(day);
  const lots = purchaseBalances(data, park, day);
  const hours = balanceHours(lots);
  const signed = new Map(latestByAccount(data, day)
    .filter(packet => customers[packet.account].park === park)
    .map(packet => [packet.account, packet]));
  const positions = listReadings(data, day, park).map(reading => accountPosition(reading, signed.get(reading.account), data));
  return {
    park,
    day,
    totals: {
      purchased: sum(hours.map(row => row.purchased)),
      available: sum(hours.map(row => row.available)),
      occupied: sum(positions.map(row => row.occupied)),
      underReview: sum(positions.filter(row => row.status === 'review').map(row => row.occupied)),
      revoked: sum(hours.map(row => row.revoked)),
      affected: sum(positions.map(row => row.revocation.kwh)),
      affectedCertificates: positions.filter(row => row.revocation.affected).length,
    },
    positions,
    hours,
  };
}

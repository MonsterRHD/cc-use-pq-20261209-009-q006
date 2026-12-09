import { h2, paragraph, table, kwh, hourLabel, disclosure, node } from './dom.js';

// 记住上次展开的小时证据；在普通日查询与撤销核查之间切换后仍保持展开。
const memory = { hoursOpen: false };

function traceHours(allocations, loads, kinds, revokedKeys) {
  const hours = loads.map((load, hour) => ({
    hour, load, covered: 0, portions: [],
  }));
  for (const allocation of allocations) {
    const hour = hours[allocation.hour];
    hour.covered += allocation.kwh;
    const revoked = revokedKeys.has(allocation.lot + '/' + allocation.hour);
    hour.portions.push(node('span', { class: 'source-line' }, [
      kinds[allocation.kind] + ' ' + allocation.lot + ' ' + kwh(allocation.kwh),
      revoked ? node('span', { class: 'revoked-mark', 'data-revoked-hour': allocation.hour,
        'data-revoked-lot': allocation.lot }, [' · 已撤销']) : null,
    ]));
  }
  return hours;
}

function lotTotals(allocations, kinds) {
  const totals = new Map();
  for (const row of allocations) {
    const prior = totals.get(row.lot) ?? { kind: row.kind, covered: 0, hours: new Set() };
    prior.covered += row.kwh;
    prior.hours.add(row.hour);
    totals.set(row.lot, prior);
  }
  return Array.from(totals.entries(), ([id, row]) => [id, kinds[row.kind], row.hours.size, kwh(row.covered)]);
}

export async function render({ read, catalog }) {
  const proof = await read('certificate').catch(error => {
    if (error.status === 404) return null;
    throw error;
  });
  if (!proof) return [h2('分时证据'), paragraph('签发后可以检查采购来源和覆盖时段。')];
  const { packet, state, revocation } = proof;
  const revokedKeys = new Set((revocation?.hours ?? []).map(row => row.lot + '/' + row.hour));
  const hours = traceHours(packet.allocations, packet.reading.load, catalog.kinds, revokedKeys);
  const hoursTable = table(['小时', '冻结用量', '覆盖', '采购来源'], hours.map(hour => [
    hourLabel(hour.hour), kwh(hour.load), kwh(hour.covered),
    node('span', { class: 'source-lines' }, hour.portions.length ? hour.portions : ['—']),
  ]), '凭证证据小时');
  const sourceTable = table(['凭证', '来源', '覆盖时段数', '覆盖电量'],
    lotTotals(packet.allocations, catalog.kinds), '凭证采购来源');
  const progress = node('progress', { max: Math.max(packet.total, 1), value: packet.covered, 'aria-label': '核证覆盖' });
  const hint = {
    current: '核对依据为当前正式凭证。',
    review: '当前计量已有更新，此处仍显示正式凭证冻结的证据。',
    cancelled: '当前凭证已撤回，签发时的份额可在凭证沿革中查询。',
    replaced: '这是历史版本，冻结证据与当时签法保持不变。',
  }[state] ?? '核对依据为当前正式凭证。';
  const revocationHint = revocation?.affected
    ? paragraph('其中 ' + revocation.hours.length + ' 个小时引用的份额已被供应方撤销（见红色标注），' +
      '当前正式凭证的这部分仍待替代办理，可在“撤销核查”中处理。',
      { 'data-trace-revocation': 'pending' })
    : null;
  const hoursDisclosure = disclosure('展开冻结小时证据', [hoursTable]);
  hoursDisclosure.open = memory.hoursOpen;
  hoursDisclosure.addEventListener('toggle', () => { memory.hoursOpen = hoursDisclosure.open; });
  return [
    h2('分时证据'), paragraph(hint), revocationHint,
    paragraph('第 ' + packet.version + ' 版 · ' +
      kwh(packet.covered) + ' / ' + kwh(packet.total), { 'data-proof-version': packet.version }),
    progress, sourceTable, hoursDisclosure,
  ];
}

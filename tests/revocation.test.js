import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyLedger } from '../ledger/store.js';
import { validateLedger } from '../ledger/validate.js';
import { acceptReading } from '../meters/readings.js';
import { registerLot, purchaseBalances } from '../matching/purchase.js';
import { currentPlan } from '../matching/allocate.js';
import { reconcile } from '../matching/reconcile.js';
import { issue, certificate } from '../attest/certificates.js';
import {
  registerRevocation, revocationBoard, revocationDetail, affectedCertificates, packetRevocation,
} from '../matching/revocation.js';
import { loadSample, sampleDay as day } from '../service/sample.js';
import { start } from '../server.js';
import { build } from '../release/build.js';

const at = '2026-12-09T06:00:00.000Z';
const fill = amount => Array(24).fill(amount);

function seeded() {
  const data = emptyLedger();
  loadSample(data);
  return data;
}

function reading(data, account, load, document = 'DOC-' + account) {
  return acceptReading(data, { account, day, revision: 1, document, load, comment: '测试分时表' }, at);
}

function lot(data, id, amount, extra = {}) {
  return registerLot(data, { park: 'LIN', day, kind: 'wind', id, amount, supplier: '测试供应方', ...extra }, at);
}

function sign(data, account, expected = 0) {
  const plan = currentPlan(data, account, day);
  return issue(data, {
    account, day, expected: plan.certificateVersion, fingerprint: plan.fingerprint,
    actor: 'ZHAO', note: '测试签发',
  }, at);
}

function revoke(data, lotId, hours, note = '供应方确认小时失效', actor = 'XU') {
  return registerRevocation(data, { actor, day, lot: lotId, hours, note }, at);
}

test('撤销登记校验小时、岗位、服务日与缩小范围规则', () => {
  const data = seeded();
  const first = revoke(data, 'B-SOLAR-09', [13, 11, 12, 11]);
  assert.equal(first.outcome, 'created');
  assert.deepEqual(first.revision.hours, [11, 12, 13]);
  assert.equal(data.revocations['B-SOLAR-09'].revisions.length, 1);
  assert.doesNotThrow(() => validateLedger(data));

  const narrowed = revoke(data, 'B-SOLAR-09', [12], '补充说明缩小范围');
  assert.equal(narrowed.outcome, 'narrowed');
  assert.equal(narrowed.revision.version, 2);
  assert.deepEqual(narrowed.revision.hours, [12]);
  assert.doesNotThrow(() => validateLedger(data));

  const restated = revoke(data, 'B-SOLAR-09', [12], '再次说明同一范围');
  assert.equal(restated.outcome, 'restated');
  assert.doesNotThrow(() => validateLedger(data));

  assert.throws(() => revoke(data, 'B-SOLAR-09', [12, 13]), { code: 'revocation-scope' });
  assert.throws(() => revoke(data, 'B-SOLAR-09', []), { code: 'revocation-hours' });
  assert.throws(() => revoke(data, 'B-SOLAR-09', [24]), { code: 'count' });
  assert.throws(() => revoke(data, 'MISSING-LOT', [12]), { code: 'unknown', status: 404 });
  assert.throws(() => registerRevocation(data, { actor: 'XU', day: '2026-12-08', lot: 'B-SOLAR-09', hours: [12], note: 'x' }, at),
    { code: 'revocation-day' });
  assert.throws(() => revoke(data, 'B-SOLAR-09', [12], '岗位不对', 'ZHAO'), { code: 'role', status: 403 });
  assert.throws(() => revoke(data, 'B-SOLAR-09', [12], '  '), { code: 'note' });
});

test('影响分析只命中真正引用失效小时的正式证，未引用客户无需重审', () => {
  const data = emptyLedger();
  reading(data, 'MILL', Array.from({ length: 24 }, (_, h) => h === 10 ? 10 : 0), 'MILL-H10');
  reading(data, 'DATA', Array.from({ length: 24 }, (_, h) => h === 11 ? 10 : 0), 'DATA-H11');
  lot(data, 'LOT-A', Array.from({ length: 24 }, (_, h) => h === 10 ? 10 : 0), { kind: 'wind' });
  lot(data, 'LOT-B', Array.from({ length: 24 }, (_, h) => h === 11 ? 10 : 0), { kind: 'solar' });
  const mill = sign(data, 'MILL');
  const dataCert = sign(data, 'DATA');
  assert.equal(mill.covered, 10);
  assert.equal(dataCert.covered, 10);

  revoke(data, 'LOT-A', [10]);
  const board = revocationBoard(data, 'LIN', day);
  assert.deepEqual(board.affected.map(row => row.account), ['MILL']);
  assert.equal(board.totals.certificates, 1);
  assert.equal(board.totals.affectedKwh, 10);
  assert.deepEqual(board.affected[0].affectedHours, [{ lot: 'LOT-A', kind: 'wind', hour: 10, kwh: 10 }]);

  const millCert = certificate(data, 'MILL', day);
  assert.equal(millCert.state, 'current');
  assert.equal(millCert.revocation.affected, true);
  const dataView = certificate(data, 'DATA', day);
  assert.equal(dataView.state, 'current');
  assert.equal(dataView.revocation.affected, false);
  assert.deepEqual(packetRevocation(data, dataCert).hours, []);

  // DATA 的核对计划仍只使用 LOT-B，撤销 LOT-A 不改变它的证据。
  const dataPlan = currentPlan(data, 'DATA', day);
  assert.deepEqual(dataPlan.allocations, [{ lot: 'LOT-B', kind: 'solar', hour: 11, kwh: 10 }]);

  // 园区外的江湾园区不受影响。
  const jiang = reconcile(data, 'JIANG', day);
  assert.equal(jiang.totals.revoked, 0);
  assert.equal(jiang.totals.affected, 0);
});

test('撤销后新核对不再给出失效份额，替代重签使用剩余合格采购', () => {
  const data = seeded();
  revoke(data, 'B-SOLAR-09', [11, 12, 13]);
  const before = currentPlan(data, 'MILL', day);
  assert.equal(before.covered, 1274);
  assert.equal(before.unmatched, 51);
  assert.ok(!before.allocations.some(a => a.lot === 'B-SOLAR-09' && [11, 12, 13].includes(a.hour)));

  // 旧第 1 版仍冻结原始签法，并被标注当前撤销影响。
  const old = certificate(data, 'MILL', day, 1);
  assert.equal(old.state, 'review'); // 计量第 2 版已到，尚未处理
  assert.equal(old.revocation.kwh, 135);
  assert.deepEqual(old.packet.allocations.find(a => a.lot === 'B-SOLAR-09' && a.hour === 12),
    { lot: 'B-SOLAR-09', kind: 'solar', hour: 12, kwh: 45 });

  lot(data, 'REPL-WIND-09', fill(30), { id: 'REPL-WIND-09', supplier: '沿江风场' });
  const replacement = currentPlan(data, 'MILL', day);
  assert.equal(replacement.covered, 1325);
  assert.equal(replacement.unmatched, 0);
  const v2 = issue(data, {
    account: 'MILL', day, expected: 1, fingerprint: replacement.fingerprint,
    actor: 'ZHAO', note: '剩余合格采购替代',
  }, at);
  assert.equal(v2.version, 2);
  assert.equal(v2.covered, 1325);
  assert.ok(!v2.allocations.some(a => a.lot === 'B-SOLAR-09' && [11, 12, 13].includes(a.hour)));
  assert.equal(certificate(data, 'MILL', day).state, 'current');
  assert.doesNotThrow(() => validateLedger(data));

  // 缩小撤销范围后，第 2 版新签结果与指纹保持不变，不被还原成旧承诺。
  revoke(data, 'B-SOLAR-09', [12], '供应方补充说明缩小范围');
  const now = certificate(data, 'MILL', day);
  assert.equal(now.packet.version, 2);
  assert.equal(now.packet.fingerprint, v2.fingerprint);
  assert.equal(now.state, 'current');
  const oldAfter = certificate(data, 'MILL', day, 1);
  assert.equal(oldAfter.state, 'replaced');
  assert.equal(oldAfter.revocation.kwh, 45);
  assert.equal(revocationBoard(data, 'LIN', day).totals.certificates, 0);
  assert.doesNotThrow(() => validateLedger(data));
});

test('替代办理守住同园区其他已签凭证的小时份额，校验仍能发现重复占用', () => {
  const data = emptyLedger();
  reading(data, 'MILL', fill(10), 'MILL-SHARE');
  reading(data, 'DATA', fill(10), 'DATA-SHARE');
  lot(data, 'SHARED-1', fill(20), { id: 'SHARED-1' });
  const millV1 = sign(data, 'MILL');
  const dataV1 = sign(data, 'DATA');
  assert.equal(millV1.covered, 240);
  assert.equal(dataV1.covered, 240);

  revoke(data, 'SHARED-1', [12]);
  const board = revocationBoard(data, 'LIN', day);
  assert.deepEqual(board.affected.map(row => row.account).sort(), ['DATA', 'MILL']);
  assert.equal(board.totals.affectedKwh, 20);

  // MILL 用新凭证补回 12 时缺口；其余小时只能用 DATA 已占用后剩下的 10 kWh。
  lot(data, 'MILL-H12', Array.from({ length: 24 }, (_, h) => h === 12 ? 10 : 0),
    { id: 'MILL-H12', kind: 'wind' });
  const plan = currentPlan(data, 'MILL', day);
  assert.equal(plan.hours[12].covered, 10);
  assert.equal(plan.hours[12].used[0].lot, 'MILL-H12');
  assert.equal(plan.hours[0].covered, 10);
  assert.equal(plan.hours[0].used[0].lot, 'SHARED-1');
  const millV2 = issue(data, {
    account: 'MILL', day, expected: 1, fingerprint: plan.fingerprint,
    actor: 'ZHAO', note: '替代 12 时',
  }, at);
  assert.equal(millV2.covered, 240);

  const balance = reconcile(data, 'LIN', day);
  const millPos = balance.positions.find(row => row.account === 'MILL');
  const dataPos = balance.positions.find(row => row.account === 'DATA');
  assert.equal(millPos.version, 2);
  assert.equal(millPos.occupied, 240);
  assert.equal(dataPos.version, 1);
  assert.equal(dataPos.occupied, 240); // DATA 的已签承诺未被替代经办挤占
  const lots = purchaseBalances(data, 'LIN', day).filter(row => row.id === 'SHARED-1')[0];
  assert.equal(lots.remain[0], 0); // 20 - MILL 10 - DATA 10
  assert.equal(lots.remain[12], 0); // 撤销小时不再可供新核对
  assert.doesNotThrow(() => validateLedger(data));

  // 账本校验仍能识别合格小时上的重复超额占用（撤销豁免只针对失效小时）。
  const over = structuredClone(data);
  const dataReading = over.readings['DATA/' + day].at(-1);
  dataReading.load[0] = 20;
  const dataPacket = over.certificates['DATA/' + day].at(-1);
  dataPacket.reading = structuredClone(dataReading);
  dataPacket.total = 250;
  const portion = dataPacket.allocations.find(row => row.hour === 0 && row.lot === 'SHARED-1');
  portion.kwh = 20;
  dataPacket.covered = dataPacket.allocations.reduce((total, row) => total + row.kwh, 0);
  assert.throws(() => validateLedger(over), { code: 'negative-quota' });
});

test('HTTP 撤销登记、幂等回执、岗位与查询入口形成同一条业务链', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'green-rev-http-'));
  const file = join(directory, 'ledger.json');
  const server = await start({ file, directory: directory + '/public' });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function request(path, settings) {
    const response = await fetch(server.endpoint + path, settings);
    return { status: response.status, data: await response.json() };
  }
  const query = '?day=' + day + '&park=LIN';
  const before = await request('/api/revocations' + query);
  assert.equal(before.status, 200);
  assert.deepEqual(before.data.cases, []);

  const body = {
    operation: 'REV-HTTP-1', actor: 'XU', day, lot: 'B-SOLAR-09', hours: [11, 12, 13],
    note: '供应方撤销三个光伏小时',
  };
  const posted = await request('/api/revocations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.value.outcome, 'created');
  assert.deepEqual(posted.data.value.revision.hours, [11, 12, 13]);
  const replay = await request('/api/revocations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  const conflict = await request('/api/revocations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, note: '同一办理编号不同内容' }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error, 'operation-conflict');

  const forbidden = await request('/api/revocations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, operation: 'REV-HTTP-2', actor: 'ZHAO' }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.error, 'role');

  const badHours = await request('/api/revocations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'REV-HTTP-3', actor: 'XU', day, lot: 'B-SOLAR-09', hours: [99], note: '越界' }),
  });
  assert.equal(badHours.status, 422);
  assert.equal(badHours.data.error, 'count');

  const board = await request('/api/revocations' + query);
  assert.equal(board.status, 200);
  assert.equal(board.data.totals.certificates, 1);
  assert.equal(board.data.affected[0].account, 'MILL');
  assert.equal(board.data.affected[0].affectedKwh, 135);

  const detail = await request('/api/revocation?day=' + day + '&lot=B-SOLAR-09');
  assert.equal(detail.status, 200);
  assert.equal(detail.data.revocation.revisions.length, 1);
  assert.equal(detail.data.affected.length, 1);

  const impact = await request('/api/revocation-impact?day=' + day + '&park=LIN&lot=B-SOLAR-09');
  assert.equal(impact.status, 200);
  assert.equal(impact.data.length, 1);

  const cert = await request('/api/certificate?day=' + day + '&account=MILL');
  assert.equal(cert.status, 200);
  assert.equal(cert.data.revocation.affected, true);
  assert.equal(cert.data.revocation.kwh, 135);

  // 单复数入口别名都可用。
  const alias = await request('/api/revoke' + query);
  assert.equal(alias.status, 200);
  assert.equal(alias.data.totals.cases, 1);
});

test('拆包入口在凭证摘要可读前的冷缓存脚本体积不超过 10 KiB，撤销视图为懒加载块', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'green-rev-bundle-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const manifest = await build({ mode: 'split', directory });
  const entry = manifest.bundles.find(file => file.entry);
  assert.ok(entry.bytes <= 10 * 1024, '入口脚本 ' + entry.bytes + ' 字节超过 10 KiB');
  const revocation = manifest.bundles.find(file => file.name === 'revocation');
  assert.ok(revocation && !revocation.entry);
  assert.ok(entry.dynamic.includes(revocation.path));
});

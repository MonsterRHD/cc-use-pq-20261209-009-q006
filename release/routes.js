import assert from 'node:assert/strict';
import { previousDay, showView, workingDay } from './check.js';

export async function intake(page) {
  const meter = await showView(page, 'meter');
  await meter.getByRole('spinbutton', { name: '计量版本' }).fill('3');
  await meter.getByLabel('计量凭据').fill('M-MILL-09-R3');
  await meter.getByLabel('00 至 23 时用量').fill(Array(24).fill('70').join(' '));
  await meter.getByLabel('收录说明').fill('用于核对新收录后各办理工作区的版本关系');
  await meter.getByRole('button', { name: '收录计量' }).click();
  await page.getByRole('status').filter({ hasText: '已收录，当前使用第 3 版。' }).waitFor();
  const procurement = await showView(page, 'purchase');
  const before = Number(await procurement.locator('[data-available]').getAttribute('data-available'));
  await procurement.getByLabel('采购凭证', { exact: true }).fill('NEW-WIND-09');
  await procurement.getByLabel('供应方').fill('沿江风场');
  await procurement.getByLabel('电源类别').selectOption('wind');
  await procurement.getByLabel('00 至 23 时采购量').fill(Array(24).fill('25').join(','));
  await procurement.getByRole('button', { name: '收录采购' }).click();
  await page.getByRole('status').filter({ hasText: '已登记 NEW-WIND-09' }).waitFor();
  await procurement.locator('[data-available="' + (before + 600) + '"]').waitFor();
  const occupied = await procurement.getByText(/待复核凭证仍占用/).innerText();
  const plan = await showView(page, 'preview');
  const covered = Number(await plan.locator('[data-covered]').getAttribute('data-covered'));
  assert.ok(covered > 1200);
  return { before, available: before + 600, occupied, covered };
}

// 撤销核查全链路：登记小时撤销 → 定位引用这些小时的正式证 → 展开证据并在视图切换后
// 继续核对同一版本及其处理状态 → 用剩余合格采购替代重签 → 缩小撤销范围不得还原新签。
export async function revocationDay(page) {
  // 前台先在普通日查询里看过 MILL 第 1 版的冻结小时证据。
  const traceBefore = await showView(page, 'trace');
  assert.equal(await traceBefore.locator('[data-proof-version]').getAttribute('data-proof-version'), '1');
  await traceBefore.getByText('展开冻结小时证据').click();
  assert.equal(await traceBefore.getByRole('region', { name: '凭证证据小时' }).locator('tbody tr').count(), 24);

  const desk = await showView(page, 'revocation');
  await desk.locator('[data-no-affected="true"]').waitFor();

  await desk.getByLabel(/采购凭证/).selectOption('B-SOLAR-09');
  await desk.getByLabel(/失效小时/).fill('11,12,13');
  await desk.getByLabel(/供应方确认/).fill('供应方确认 11 至 13 时光伏份额不再具备核证资格');
  await desk.getByRole('button', { name: '登记撤销 / 缩小范围' }).click();
  await page.getByRole('status').filter({ hasText: '已登记 B-SOLAR-09' }).waitFor();
  await desk.locator('[data-revocation-totals]').waitFor();
  let totals = JSON.parse(await desk.locator('[data-revocation-totals]').getAttribute('data-revocation-totals'));
  assert.equal(totals.cases, 1);
  assert.equal(totals.certificates, 1);
  assert.equal(totals.affectedKwh, 135);

  // 前台也可从普通日凭证摘要上的“撤销影响”标签直接进入撤销核查。
  await page.locator('#status button.tag-revoked').first().click();
  await desk.locator('[data-revocation-totals]').waitFor();

  await desk.locator('button[data-affected-account="MILL"][data-affected-version="1"]').click();
  const detail = desk.locator('[data-revocation-detail]');
  await detail.locator('[data-affected-certificate="MILL/1"]').waitFor();
  await detail.getByRole('region', { name: '凭证小时证据' }).locator('tbody tr').first().waitFor();
  assert.equal(await detail.getByRole('region', { name: '凭证小时证据' }).locator('tbody tr').count(), 24);
  assert.ok(await detail.locator('[data-revoked-hour="12"]').first().isVisible());
  assert.match(await detail.innerText(), /待替代/);

  // 频繁在普通日分时证据与撤销核查之间切换：回来后仍能看到原来的第 1 版小时证据与状态。
  const traceAgain = await showView(page, 'trace');
  await traceAgain.getByRole('region', { name: '凭证证据小时' }).waitFor();
  assert.equal(await traceAgain.getByRole('region', { name: '凭证证据小时' }).locator('tbody tr').count(), 24);
  const deskReturned = await showView(page, 'revocation');
  const returnedDetail = deskReturned.locator('[data-revocation-detail]');
  await returnedDetail.locator('[data-affected-certificate="MILL/1"]').waitFor();
  assert.equal(await returnedDetail.getByRole('region', { name: '凭证小时证据' }).locator('tbody tr').count(), 24);
  assert.match(await returnedDetail.innerText(), /待替代/);

  // 替代经办先收录一张剩余合格的风电采购，再从当前真实资格重新核对并签发。
  const procurement = await showView(page, 'purchase');
  await procurement.getByLabel('采购凭证', { exact: true }).fill('REPL-WIND-09');
  await procurement.getByLabel('供应方').fill('沿江风场');
  await procurement.getByLabel('电源类别').selectOption('wind');
  await procurement.getByLabel('00 至 23 时采购量').fill(Array(24).fill('30').join(' '));
  await procurement.getByRole('button', { name: '收录采购' }).click();
  await page.getByRole('status').filter({ hasText: '已登记 REPL-WIND-09' }).waitFor();

  const plan = await showView(page, 'preview');
  const covered = Number(await plan.locator('[data-covered]').getAttribute('data-covered'));
  assert.equal(covered, 1325);
  await plan.getByLabel('签发说明').fill('从剩余合格风电与水电份额替代失效的三个光伏小时');
  await plan.getByRole('button', { name: '确认签发' }).click();
  await page.locator('#status [data-state="current"]').waitFor();
  assert.match(await page.locator('#message').innerText(), /签发第 2 版/);

  // 回到撤销核查：原先展开的第 1 版证据仍在，状态已变为被第 2 版替代。
  const handled = await showView(page, 'revocation');
  const handledDetail = handled.locator('[data-revocation-detail]');
  await handledDetail.locator('[data-affected-certificate="MILL/1"]').waitFor();
  assert.match(await handledDetail.innerText(), /已由第 2 版替代/);
  assert.ok(await handledDetail.locator('[data-revoked-hour="12"]').count() >= 1);
  await handled.locator('[data-no-affected="true"]').waitFor();
  totals = JSON.parse(await handled.locator('[data-revocation-totals]').getAttribute('data-revocation-totals'));
  assert.equal(totals.certificates, 0);

  // 供应方补充说明缩小撤销范围；客户的第 2 版新签结果必须保持，不得还原成旧承诺。
  await handled.getByLabel(/采购凭证/).selectOption('B-SOLAR-09');
  await handled.getByLabel(/失效小时/).fill('12');
  await handled.getByLabel(/供应方确认/).fill('补充说明：经复核仅 12 时光伏份额失效，其余小时恢复资格');
  await handled.getByRole('button', { name: '登记撤销 / 缩小范围' }).click();
  await page.getByRole('status').filter({ hasText: '已按补充说明缩小 B-SOLAR-09' }).waitFor();
  await handled.locator('[data-case-hours="12"]').waitFor();
  assert.match(await page.locator('#status').innerText(), /第 2 版/);
  await page.locator('#status [data-state="current"]').waitFor();

  const traceFinal = await showView(page, 'trace');
  assert.equal(await traceFinal.locator('[data-proof-version]').getAttribute('data-proof-version'), '2');
  assert.equal(await traceFinal.locator('[data-trace-revocation]').count(), 0);
  assert.equal(await traceFinal.locator('[data-revoked-hour]').count(), 0);

  return { affectedKwh: 135, affectedHours: 3, replacedVersion: 2, narrowedHours: [12], coveredAfterReplacement: covered };
}

export const scenarioMap = Object.freeze({
  working: workingDay,
  previous: previousDay,
  intake,
  revocation: revocationDay,
});

export function oops(error) {
  console.error(error);
  process.exitCode = 1;
}

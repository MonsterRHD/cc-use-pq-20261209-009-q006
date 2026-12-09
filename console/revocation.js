import { h2, paragraph, table, kwh, hourLabel, edit, noteField, selectField, textField, button, node } from './dom.js';

// 模块级记忆：在普通日查询与撤销核查之间切换后，仍恢复刚才核查的凭证版本、
// 展开的小时证据及其最新处理状态（数据每次重新读取，状态以当前账本为准）。
const memory = { account: null, version: null, evidenceOpen: true, caseHours: new Set() };

function parseHourList(value) {
  const entries = String(value ?? '').trim().split(/[\s,，、;；]+/u).filter(Boolean);
  if (!entries.length || entries.length > 24) {
    throw new Error('请填写 0 至 23 的小时序号，用逗号或空格分隔，例如 11,12,13。');
  }
  const hours = entries.map(entry => {
    if (!/^\d{1,2}$/.test(entry) || Number(entry) > 23) {
      throw new Error('小时序号须为 0 至 23 的整数：“' + entry + '”无效。');
    }
    return Number(entry);
  });
  return [...new Set(hours)].sort((a, b) => a - b);
}

function disposition(cert) {
  const { packet, state, latest, revocation } = cert;
  if (state === 'replaced') {
    return { tone: 'replaced', label: '已被第 ' + latest + ' 版替代',
      text: '这是第 ' + packet.version + ' 版的冻结证据，已由第 ' + latest +
        ' 版替代；它当初如何签发仍完整保留，下列失效小时按当前登记标注最新处理状态。' };
  }
  if (state === 'cancelled') {
    return { tone: 'cancelled', label: '已撤回', text: '该凭证已撤回，不再占用份额；签发时的小时证据仍可查阅。' };
  }
  if (revocation.affected) {
    return { tone: 'pending', label: '待替代',
      text: '第 ' + packet.version + ' 版仍是当前正式凭证，其中 ' + kwh(revocation.kwh) +
        '（' + revocation.hours.length + ' 个小时份额）已被供应方撤销，尚未完成替代办理。' };
  }
  return { tone: 'ok', label: '资格有效', text: '第 ' + packet.version + ' 版引用的份额按当前查得到的资格均有效。' };
}

function evidenceTable(cert, catalog) {
  const { packet, revocation } = cert;
  const revokedKeys = new Set(revocation.hours.map(row => row.lot + '/' + row.hour));
  const rows = packet.reading.load.map((load, hour) => {
    const portions = packet.allocations.filter(part => part.hour === hour);
    const covered = portions.reduce((total, part) => total + part.kwh, 0);
    const sources = node('span', { class: 'source-lines' }, portions.length ? portions.map(part => {
      const revoked = revokedKeys.has(part.lot + '/' + hour);
      return node('span', { class: 'source-line' }, [
        catalog.kinds[part.kind] + ' ' + part.lot + ' ' + kwh(part.kwh),
        revoked
          ? node('span', { class: 'revoked-mark', 'data-revoked-hour': hour, 'data-revoked-lot': part.lot }, [' · 该小时已撤销'])
          : null,
      ]);
    }) : ['—']);
    const revokedHere = portions.some(part => revokedKeys.has(part.lot + '/' + hour));
    const status = revokedHere
      ? node('span', { class: 'tag tag-revoked', 'data-state': 'affected', 'data-revoked-hour': hour }, ['失效待替代'])
      : node('span', { class: 'tag tag-ok' }, ['合格']);
    return [hourLabel(hour), kwh(load), kwh(covered), sources, status];
  });
  return table(['小时', '冻结用量', '该证覆盖', '采购来源', '当前资格'], rows, '凭证小时证据');
}

function caseHourTable(caseRow, amount) {
  const revokedSet = new Set(caseRow.hours);
  return table(['小时', '采购量', '本次撤销量', '状态'], Array.from({ length: 24 }, (_, hour) => {
    const quantity = amount[hour] ?? 0;
    const revoked = revokedSet.has(hour);
    return [
      hourLabel(hour),
      kwh(quantity),
      revoked ? kwh(quantity) : '—',
      revoked
        ? node('span', { class: 'tag tag-revoked', 'data-state': 'affected', 'data-revoked-hour': hour, 'data-revoked-lot': caseRow.lot }, ['撤销失效'])
        : node('span', { class: 'tag tag-ok' }, ['合格']),
    ];
  }), caseRow.lot + ' 撤销小时');
}

export async function render({ read, write, report, catalog, scope, navigate }) {
  const [board, lots] = await Promise.all([
    read('revocations'),
    read('purchases'),
  ]);

  const detail = node('div', { class: 'stacked', 'data-revocation-detail': '' }, [
    paragraph('在上方受影响凭证中选择“核查证据”，这里会展开它当初引用的小时及当前处理状态。'),
  ]);
  let stamp = 0;

  const loadEvidence = async (account, version) => {
    const mine = ++stamp;
    try {
      const cert = await read('certificate', { account, version });
      if (mine !== stamp) return;
      memory.account = account;
      memory.version = version;
      const tone = disposition(cert);
      const hoursDetails = node('details', { class: 'evidence-hours' }, [
        node('summary', {}, ['展开 24 小时冻结证据与当前资格']),
        evidenceTable(cert, catalog),
      ]);
      hoursDetails.open = memory.evidenceOpen;
      hoursDetails.addEventListener('toggle', () => { memory.evidenceOpen = hoursDetails.open; });
      const actionsRow = node('div', { class: 'row' }, [
        button('前往核对并替代签发', () => navigate('preview', { account: cert.packet.account }),
          { 'data-replace-account': cert.packet.account }),
        button('查看该客户分时证据', () => navigate('trace', { account: cert.packet.account })),
      ]);
      detail.replaceChildren(
        paragraph('客户 ' + (catalog.customers[account]?.title ?? account) +
          ' · 第 ' + cert.packet.version + ' 版 · 冻结凭据 ' + cert.packet.reading.document,
        { 'data-affected-certificate': account + '/' + cert.packet.version }),
        node('p', {}, [
          node('span', { class: 'tag tag-' + tone.tone, 'data-state': tone.tone }, [tone.label]),
          ' ' + tone.text,
        ]),
        paragraph('签发说明：' + cert.packet.note),
        hoursDetails,
        actionsRow,
      );
    } catch (error) {
      if (mine === stamp) report(error);
    }
  };

  const totals = board.totals;
  const summary = paragraph(
    scope.park ? catalog.parks[scope.park] + ' · ' + scope.day + '　' : '',
    { 'data-revocation-scope': scope.park + '/' + scope.day },
  );
  const boardSummary = paragraph(
    '已登记撤销 ' + totals.cases + ' 张采购凭证；' +
    totals.certificates + ' 张当前正式证确实引用了失效小时，涉及待替代覆盖 ' + kwh(totals.affectedKwh) +
    '、' + totals.affectedHours + ' 个凭证-小时份额；撤销的采购规模合计 ' + kwh(totals.revokedKwh) + '。',
    { 'data-revocation-totals': JSON.stringify(totals) },
  );

  const affectedTable = totals.certificates
    ? table(['用电户', '正式凭证', '计量版本（现/冻结）', '受影响小时', '失效份额', '处理'],
      board.affected.map(row => [
        row.title,
        '第 ' + row.version + ' 版',
        (row.currentReadingRevision ?? '—') + ' / ' + row.readingRevision + (row.meterReview ? '（计量待复核）' : ''),
        row.affectedHours.map(part => hourLabel(part.hour)).join(' '),
        kwh(row.affectedKwh),
        button('核查证据', () => loadEvidence(row.account, row.version), {
          'data-affected-account': row.account,
          'data-affected-version': row.version,
          'aria-label': '核查 ' + row.title + ' 第 ' + row.version + ' 版受影响小时',
        }),
      ]), '受影响正式凭证')
    : paragraph('当前没有正式凭证引用登记中的失效小时；未引用失效小时的客户无需整日重审。',
      { 'data-no-affected': 'true' });

  const lotAmounts = new Map(lots.map(lot => [lot.id, lot.amount]));
  const caseCards = board.cases.map(caseRow => {
    const hoursKey = caseRow.lot;
    const hourDetails = node('details', { class: 'case-hours' }, [
      node('summary', {}, [caseRow.lot + ' 小时撤销明细（' + caseRow.hours.map(hourLabel).join('、') + '）']),
      caseHourTable(caseRow, lotAmounts.get(caseRow.lot) ?? []),
    ]);
    hourDetails.open = memory.caseHours.has(hoursKey);
    hourDetails.addEventListener('toggle', () => {
      if (hourDetails.open) memory.caseHours.add(hoursKey);
      else memory.caseHours.delete(hoursKey);
    });
    const revisionRows = caseRow.revisions.slice().reverse().map(revision => [
      '第 ' + revision.version + ' 版',
      revision.hours.map(hourLabel).join(' '),
      revision.note,
      revision.actor,
      revision.at,
    ]);
    const revisionDetails = node('details', { class: 'case-revisions' }, [
      node('summary', {}, ['撤销往来与补充说明（' + caseRow.revisions.length + ' 版）']),
      table(['版本', '失效小时', '说明', '登记岗位', '时间'], revisionRows, caseRow.lot + ' 撤销往来'),
    ]);
    return node('div', { class: 'stacked case-card', 'data-revocation-case': caseRow.lot }, [
      paragraph(
        '采购凭证 ' + caseRow.lot + '｜' + catalog.kinds[caseRow.kind] + '｜供应方 ' + caseRow.supplier +
        '｜当前撤销范围第 ' + caseRow.version + ' 版：' + caseRow.hours.map(hourLabel).join('、') +
        (caseRow.affectedCount ? '｜影响 ' + caseRow.affectedCount + ' 张正式证、' + kwh(caseRow.affectedKwh) : '｜暂无正式证引用'),
        { 'data-case-hours': caseRow.hours.join(',') },
      ),
      hourDetails,
      revisionDetails,
    ]);
  });

  const lotEntries = lots.map(lot => [lot.id, lot.id + '｜' + catalog.kinds[lot.kind] + '｜' + lot.supplier]);
  const form = edit('登记撤销 / 缩小范围', [
    selectField('采购凭证（本园区当日）', 'lot', lotEntries),
    textField('失效小时序号（0-23，逗号分隔）', 'hours', { placeholder: '例如 11,12,13', maxlength: 48, required: '' }),
    noteField('供应方确认或补充说明', 'note'),
  ], async values => {
    try {
      const hours = parseHourList(values.hours);
      await write('revocations', { actor: 'XU', lot: values.lot, hours, note: values.note }, result => {
        memory.caseHours.add(result.lot);
        const action = result.outcome === 'narrowed' ? '已按补充说明缩小 ' :
          result.outcome === 'restated' ? '已补充登记 ' : '已登记 ';
        return action + result.lot + ' 的撤销范围（第 ' + result.revision.version +
          ' 版，' + result.revision.hours.length + ' 个小时）；引用这些小时的正式证已列入核查。';
      });
    } catch (error) {
      report(error);
    }
  });

  const content = [
    h2('撤销核查'),
    summary,
    boardSummary,
    h2('受影响的正式凭证'),
    affectedTable,
    detail,
    h2('采购凭证撤销登记'),
    ...caseCards,
    form,
  ];

  // 返回本视图时恢复上次核查的小时证据，并按当前账本重新读取处理状态。
  if (memory.account && memory.version) {
    void loadEvidence(memory.account, memory.version);
  }
  return content;
}

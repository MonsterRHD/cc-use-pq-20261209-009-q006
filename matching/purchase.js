import { code,date,from,parks,kinds,slots,note,demand,sum } from '../meters/rules.js';

export function registerLot(data,input,at) {
  const id=code(input.id,'采购批次');
  demand(!data.lots[id],'lot-exists','已收录该采购凭证',409);
  from(parks,input.park,'园区');
  from(kinds,input.kind,'电源类别');
  const day=date(input.day);
  const amount=slots(input.amount,'可核采购量');
  demand(sum(amount)>0,'empty-lot','采购凭证须有正份额');
  const lot={id,park:input.park,kind:input.kind,day,amount,supplier:note(input.supplier,'供应方',80),at};
  data.lots[id]=lot;
  return lot;
}

export function lotsFor(data,park,day) {
  from(parks,park,'园区');
  date(day);
  return Object.values(data.lots).filter(row=>row.park===park&&row.day===day)
    .sort((a,b)=>a.id.localeCompare(b.id));
}

export function latestByAccount(data,day) {
  return Object.values(data.certificates).map(stack=>stack.at(-1)).filter(row=>row.day===day);
}

export function revocationOf(data,lotId) {
  return data.revocations?.[lotId] ?? null;
}

export function revokedHourSet(data,lotId) {
  const record = revocationOf(data,lotId);
  return new Set(record ? record.revisions.at(-1).hours : []);
}

export function availability(data,park,day,exclude) {
  const results=lotsFor(data,park,day).map(lot=>{
    const revokedHours=[...revokedHourSet(data,lot.id)].sort((a,b)=>a-b);
    const revoked=new Array(24).fill(0);
    const remain=lot.amount.slice();
    for(const hour of revokedHours) {
      revoked[hour]=lot.amount[hour];
      remain[hour]=0;
    }
    return {...lot,remain,revokedHours,revoked,
      occupied:new Array(24).fill(0),affected:new Array(24).fill(0)};
  });
  const map=new Map(results.map(lot=>[lot.id,lot]));
  for(const packet of latestByAccount(data,day)) {
    if(packet.account===exclude||packet.status!=='issued') continue;
    for(const row of packet.allocations) {
      const lot=map.get(row.lot);
      if(!lot) continue;
      if(lot.revokedHours.includes(row.hour)) {
        // 失效小时的合格份额已在供给侧移除；冻结凭证仍引用的部分记为待替代影响。
        lot.affected[row.hour]+=row.kwh;
        continue;
      }
      lot.occupied[row.hour]+=row.kwh;
      lot.remain[row.hour]-=row.kwh;
      demand(lot.remain[row.hour]>=0,'negative-quota','采购凭证超出可用份额',500);
    }
  }
  return results;
}

export function purchaseBalances(data,park,day) {
  return availability(data,park,day).map(lot=>({...lot,
    purchased:sum(lot.amount),available:sum(lot.remain),used:sum(lot.amount)-sum(lot.remain),
    revokedTotal:sum(lot.revoked),occupiedTotal:sum(lot.occupied),affectedTotal:sum(lot.affected)}));
}

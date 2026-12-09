// 撤销能力的短名入口；实现集中在 revocation.js，保持单一业务规则来源。
export {
  registerRevocation,
  packetRevocation,
  affectedCertificates,
  revocationBoard,
  revocationDetail,
  listRevocations,
  revocationImpact,
} from './revocation.js';

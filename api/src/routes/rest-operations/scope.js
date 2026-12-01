import { getForumMutationScope } from '../../security/forum-rest-policy.js';
import { getMarketplaceMutationScope } from '../../security/marketplace-rest-policy.js';
import { getEventsMutationScope } from '../../security/events-rest-policy.js';
import { getEconomyMutationScope } from '../../security/economy-rest-policy.js';
import { getSupportQaMutationScope } from '../../security/support-qa-rest-policy.js';
import { getMusicMutationScope } from '../../security/music-rest-write-policy.js';
import { getGalleryMutationScope } from '../../security/gallery-rest-policy.js';
import { getUsersAccessMutationScope } from '../../security/users-access-rest-policy.js';

const scopePolicies = [
  getForumMutationScope,
  getMarketplaceMutationScope,
  getEventsMutationScope,
  getEconomyMutationScope,
  getSupportQaMutationScope,
  getMusicMutationScope,
  getGalleryMutationScope,
  getUsersAccessMutationScope,
];

function addScope(where, scopeSql) {
  if (!scopeSql) return where;
  return where ? `${where} AND ${scopeSql}` : `WHERE ${scopeSql}`;
}

export function applyMutationScopes(where, params, table, user, operation, parameterOffset = 0) {
  const scopedParams = [...params];
  let scopedWhere = where;
  for (const getScope of scopePolicies) {
    const scope = getScope(table, user, parameterOffset + scopedParams.length + 1, operation);
    scopedWhere = addScope(scopedWhere, scope.sql);
    scopedParams.push(...scope.params);
  }
  return { where: scopedWhere, params: scopedParams };
}

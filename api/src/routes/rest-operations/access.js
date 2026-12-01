import { assertCoreRestAccess } from '../../security/core-rest-policy.js';
import { sanitizeTable } from '../rest-utils.js';
import { assertForumMutationAccess } from '../../security/forum-rest-policy.js';
import { assertMarketplaceMutationAccess } from '../../security/marketplace-rest-policy.js';
import { assertEventsMutationAccess } from '../../security/events-rest-policy.js';
import { assertEconomyMutationAccess } from '../../security/economy-rest-policy.js';
import { assertSupportQaMutationAccess } from '../../security/support-qa-rest-policy.js';
import { assertMusicMutationAccess } from '../../security/music-rest-write-policy.js';
import { assertGalleryMutationAccess } from '../../security/gallery-rest-policy.js';
import { assertAdsMutationAccess } from '../../security/ads-rest-policy.js';
import { assertRadioMutationAccess } from '../../security/radio-rest-policy.js';
import { assertAdminEmailAccess } from '../../security/admin-email-rest-policy.js';
import { assertCatalogMutationAccess } from '../../security/catalog-rest-policy.js';
import { assertUsersAccessMutation } from '../../security/users-access-rest-policy.js';

export async function assertRestMutationAccess(client, req, operation) {
  const { table: tableName } = req.params;
  const { user } = req;
  const payload = operation === 'delete' ? {} : req.body || {};
  await assertCoreRestAccess(tableName, user, operation, client);
  const table = sanitizeTable(tableName);
  await assertAdminEmailAccess(client, tableName, user);
  assertCatalogMutationAccess(tableName, user);
  assertForumMutationAccess(tableName, user, operation);
  assertMarketplaceMutationAccess(tableName, user);
  assertEventsMutationAccess(tableName, user);
  assertEconomyMutationAccess(tableName, user, operation);
  assertSupportQaMutationAccess(tableName, user, operation);
  assertMusicMutationAccess(tableName, user, operation, payload);
  assertGalleryMutationAccess(tableName, user, operation);
  assertAdsMutationAccess(tableName, user, operation, payload);
  assertRadioMutationAccess(tableName, user);
  assertUsersAccessMutation(tableName, user, operation);
  return table;
}

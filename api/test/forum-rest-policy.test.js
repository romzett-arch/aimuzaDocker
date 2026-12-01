import assert from 'node:assert/strict';
import test from 'node:test';
import { getMutationColumns } from '../src/routes/rest-operations/columns.js';
import { assertForumMutationAccess, getForumMutationScope } from '../src/security/forum-rest-policy.js';

const table = 'forum_warning_appeals';
const author = { id: 'author', role: 'authenticated', app_role: 'user' };
const moderator = { id: 'moderator', role: 'authenticated', app_role: 'moderator' };
const service = { id: 'service-role', role: 'service_role' };

test('forum appeal review permits moderators to update appeals from other users', () => {
  assert.doesNotThrow(() => assertForumMutationAccess(table, author, 'insert'));
  assert.throws(() => assertForumMutationAccess(table, author, 'update'), { status: 403 });
  assert.throws(() => assertForumMutationAccess(table, moderator, 'delete'), { status: 403 });
  assert.doesNotThrow(() => assertForumMutationAccess(table, moderator, 'update'));
  assert.doesNotThrow(() => assertForumMutationAccess(table, service, 'delete'));
  assert.deepEqual(getForumMutationScope(table, moderator, 3, 'update'), { sql: '', params: [] });
});

test('forum appeal submission accepts text while review updates accept only review columns', () => {
  const review = {
    status: 'accepted', resolved_by: moderator.id, moderator_response: 'review', resolved_at: '2026-12-01',
  };
  const row = { warning_id: 'warning', user_id: author.id, message: 'appeal', ...review };

  for (const actor of [author, moderator]) {
    assert.deepEqual(getMutationColumns(table, row, actor, 'insert'), ['warning_id', 'user_id', 'message']);
  }
  assert.deepEqual(getMutationColumns(table, row, moderator, 'update'), Object.keys(review));
});

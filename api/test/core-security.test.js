import test from 'node:test';
import assert from 'node:assert/strict';
import {assertCoreRestAccess,coreScope,coreReadColumns,assertJoinColumns} from '../src/security/core-rest-policy.js';
import {assertCoreRpcAccess} from '../src/security/core-rpc-policy.js';
import {parseFilters,parseSelect} from '../src/routes/rest-utils.js';
const user={id:'actor',role:'authenticated',app_role:'user'};
const rls={query:async()=>({rows:[{relrowsecurity:true}]})};
test('REST denies unknown, internal and staff resources before any query',async()=>{
 for(const table of ['auth.users','unlisted_table','email_verifications','api_refresh_sessions','api_keys']) await assert.rejects(()=>assertCoreRestAccess(table,user,'read',rls));
 for(const table of ['payments','balance_transactions','track_addons']) {
  await assert.rejects(()=>assertCoreRestAccess(table,null,'read',rls));
  await assert.rejects(()=>assertCoreRestAccess(table,user,'PATCH',rls));
  assert.deepEqual(coreScope(table,user).params,['actor']);
 }
});
test('missing row security is a refusal, including existing allowlisted tables',async()=>{
 await assert.rejects(()=>assertCoreRestAccess('tracks',user,'read',{query:async()=>({rows:[{relrowsecurity:false}]})}));
 await assert.doesNotReject(()=>assertCoreRestAccess('tracks',null,'read',rls));
});
test('allows public reads from the forum author view and retains the general RLS check', async () => {
 const name = 'forum_author_profiles';
 const view = {query: async () => ({rows: [{relkind: 'v', relrowsecurity: false}]})};
 await assert.doesNotReject(() => assertCoreRestAccess(name, user, 'read', view));
 await assert.doesNotReject(() => assertCoreRestAccess(name, null, 'read', view));
 await assert.rejects(() => assertCoreRestAccess('tracks', user, 'read', view), {status: 403});
 await assert.rejects(() => assertCoreRestAccess(name, user, 'read', {
  query: async () => ({rows: [{relkind: 'r', relrowsecurity: false}]})
 }), {status: 403});
 for (const operation of ['insert', 'update', 'delete']) {
  await assert.rejects(() => assertCoreRestAccess(name, user, operation, view), {status: 403});
 }
 assert.equal(coreReadColumns(name, user, {}, '*'), '"user_id","username","avatar_url"');
 assert.throws(() => coreReadColumns(name, user, {}, '"username","balance"'), {status: 403});
 assert.throws(() => coreReadColumns(name, user, {email: 'eq.fixture@example.invalid'}, '*'), {status: 403});
});
test('public profile queries and embeds cannot select finance or authentication fields',()=>{
 assert(!coreReadColumns('profiles',null,{},'*').includes('balance'));
 assert.throws(()=>coreReadColumns('profiles',null,{},'"email"'));
 assert.throws(()=>coreReadColumns('profiles',null,{balance:'gt.100'},'*'));
 assert.throws(()=>coreReadColumns('profiles',null,{or:'(email.eq.private@example.invalid)'},'*'));
 assert.throws(()=>coreReadColumns('profiles',null,{order:'balance.desc'},'*'));
 assert.throws(()=>coreReadColumns('addon_services',null,{base_cost_credits:'gt.5'},'*'));
 assert.throws(()=>coreReadColumns('addon_services',null,{},'"provider_options"'));
 assert.throws(()=>assertJoinColumns('profiles',['balance'],user));
 assert.throws(()=>parseSelect('secrets:email_verifications(code)','public."tracks"',user));
});

test('suggested creators can select and order by the public follower counter',()=>{
 const query={select:'user_id,username,avatar_url,followers_count',order:'followers_count.desc.nullslast',limit:'6'};
 for(const actor of [null,user]) {
  const {columns}=parseSelect(query.select,'public."profiles"',actor);
  assert.doesNotThrow(()=>coreReadColumns('profiles',actor,query,columns));
  assert.match(coreReadColumns('profiles',actor,{},'*'),/"followers_count"/);
  assert.doesNotThrow(()=>assertJoinColumns('profiles',['user_id','username','followers_count'],actor));
  for(const name of ['email','balance','session_version']) {
   assert.throws(()=>coreReadColumns('profiles',actor,{order:`${name}.desc`},'"user_id"'));
   assert.throws(()=>coreReadColumns('profiles',actor,{},`"${name}"`));
  }
 }
});
test('unknown and malformed filters cannot broaden a mutation',()=>{
 for(const query of [{id:'unsupported.value'},{id:'not.unknown.x'},{and:'(id.eq.actor,bad)'},{or:'(bad)'},{id:'is.invalid'}]) assert.throws(()=>parseFilters(query));
 const parsed=parseFilters({and:'(user_id.eq.actor,or.(status.eq.ready,status.eq.pending))'});
 assert.match(parsed.where,/AND/);assert.match(parsed.where,/OR/);assert.deepEqual(parsed.params,['actor','ready','pending']);
});

test('catalog, permission and copyright embeds allow only their display fields',()=>{
 for (const selection of [
  'id,title,genre:genres(id,name_ru),model:ai_models(name,is_hot)',
  'id,category:permission_categories(key)',
  '*,track:tracks(title,cover_url,audio_url)',
 ]) assert.doesNotThrow(()=>parseSelect(selection,'public."tracks"',user));
 for (const [table, column] of [['ai_models','provider_options'],['permission_categories','internal_secret'],['tracks','generation_params']]) {
  assert.throws(()=>parseSelect(`embedded:${table}(id,${column})`,'public."tracks"',user));
 }
});
test('internal RPC and admin RPC are not anonymous or ordinary-user capabilities',()=>{
 for(const name of ['get_last_messages','get_unread_counts','admin_add_xp','security_complete_wav']) assert.throws(()=>assertCoreRpcAccess(name,null));
 assert.throws(()=>assertCoreRpcAccess('security_reserve_wav',user));
 assert.throws(()=>assertCoreRpcAccess('radio_award_listen_xp',user));
 assert.throws(()=>assertCoreRpcAccess('admin_get_user_financial_summary',user));
 assert.doesNotThrow(()=>assertCoreRpcAccess('get_hero_stats',null));
});
test('unprefixed admin RPCs require an administrator',()=>{
 const admin={...user,app_role:'admin'};
 for(const name of ['cleanup_old_logs','get_admin_deposit_stats','get_admin_gateway_payments_dashboard']) {
  assert.throws(()=>assertCoreRpcAccess(name,null),{status:401});
  assert.throws(()=>assertCoreRpcAccess(name,user),{status:403,code:'ADMIN_REQUIRED'});
  assert.doesNotThrow(()=>assertCoreRpcAccess(name,admin));
 }
 // В базе EXECUTE не выдан роли anon — поэтому вызов только для авторизованного пользователя.
 assert.throws(()=>assertCoreRpcAccess('marketplace_default_license_terms',null),{status:401});
 assert.doesNotThrow(()=>assertCoreRpcAccess('marketplace_default_license_terms',user));
 assert.throws(()=>assertCoreRpcAccess('record_feed_feedback',null),{status:401});
 assert.doesNotThrow(()=>assertCoreRpcAccess('record_feed_feedback',user));
 assert.doesNotThrow(()=>assertCoreRpcAccess('get_prediction_votes',user));
});

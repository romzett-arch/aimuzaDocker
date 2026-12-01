import { gatewayPool as pool } from '../../gateway-db.js';
import { setJwtClaims, resetJwtClaims, parseSelect } from '../rest-utils.js';
import { applyForumInsertOwnership, assertForumInsertRelation } from '../../security/forum-rest-policy.js';
import {
  applyMarketplaceInsertOwnership,
  assertMarketplaceInsertRelation,
} from '../../security/marketplace-rest-policy.js';
import { applyEventsInsertOwnership, assertEventsInsertRelation } from '../../security/events-rest-policy.js';
import {
  applySupportQaInsertOwnership,
  assertSupportQaInsertRelation,
} from '../../security/support-qa-rest-policy.js';
import { applyMusicInsertOwnership } from '../../security/music-rest-write-policy.js';
import { assertMusicInsertRelation } from '../../security/music-rest-insert-relations.js';
import { applyGalleryInsertOwnership, assertGalleryInsertRelation } from '../../security/gallery-rest-policy.js';
import { applyUsersAccessInsertOwnership } from '../../security/users-access-rest-policy.js';
import { assertRestMutationAccess } from './access.js';
import { getMutationColumns } from './columns.js';

const MAX_BATCH_SIZE = 100;

export async function handlePost(req, res) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setJwtClaims(client, req.user);
    const table = await assertRestMutationAccess(client, req, 'insert');
    const inputRows = Array.isArray(req.body) ? req.body : [req.body];
    const rows = inputRows.map(row => applyUsersAccessInsertOwnership(req.params.table, applyGalleryInsertOwnership(req.params.table, applyMusicInsertOwnership(req.params.table, applySupportQaInsertOwnership(req.params.table, applyEventsInsertOwnership(
      req.params.table,
      applyMarketplaceInsertOwnership(
        req.params.table,
        applyForumInsertOwnership(req.params.table, row, req.user),
        req.user,
      ),
      req.user,
    ), req.user), req.user), req.user), req.user));
    if (rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No data' }); }
    if (rows.length > MAX_BATCH_SIZE) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Batch size exceeds limit of ${MAX_BATCH_SIZE}` }); }

    const results = [];
    for (const row of rows) {
      await assertForumInsertRelation(client, req.params.table, row, req.user);
      await assertMarketplaceInsertRelation(client, req.params.table, row, req.user);
      await assertEventsInsertRelation(client, req.params.table, row, req.user);
      await assertSupportQaInsertRelation(client, req.params.table, row, req.user);
      await assertMusicInsertRelation(client, req.params.table, row, req.user);
      await assertGalleryInsertRelation(client, req.params.table, row, req.user);
      const cols = getMutationColumns(req.params.table, row, req.user, 'insert');
      if (cols.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No valid columns' }); }

      const vals = cols.map(c => row[c]);
      const placeholders = cols.map((_, i) => {
        const v = vals[i];
        if (v !== null && typeof v === 'object') return `$${i + 1}::jsonb`;
        return `$${i + 1}`;
      });
      const sqlParams = vals.map(v => (v !== null && typeof v === 'object') ? JSON.stringify(v) : v);

      const prefer = req.headers.prefer || '';
      let sql;
      const onConflict = req.query.on_conflict;
      if (prefer.includes('resolution=merge-duplicates') && onConflict) {
        const conflictCols = onConflict.split(',')
          .map(c => c.trim())
          .filter(c => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c))
          .map(c => `"${c}"`).join(', ');
        if (!conflictCols) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Invalid on_conflict columns' }); }
        const conflictNames = onConflict.split(',').map(x => x.trim());
        const updateCols = cols
          .filter(c => !conflictNames.includes(c))
          .map(c => `"${c}" = EXCLUDED."${c}"`);
        sql = `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders.join(', ')})
               ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateCols.join(', ')}
               RETURNING *`;
      } else {
        sql = `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
      }

      const result = await client.query(sql, sqlParams);
      results.push(...result.rows);
    }

    const selectStr = req.query.select;
    if (selectStr && selectStr !== '*' && results.length > 0) {
      try {
        const { columns: selectCols } = parseSelect(selectStr, table);
        if (selectCols !== '*') {
          const ids = results.map(r => r.id).filter(Boolean);
          if (ids.length > 0) {
            const phs = ids.map((_, i) => `$${i + 1}`).join(', ');
            const enrichSql = `SELECT ${selectCols} FROM ${table} WHERE "id" IN (${phs})`;
            const enrichResult = await client.query(enrichSql, ids);
            const enrichMap = new Map(enrichResult.rows.map(r => [r.id, r]));
            for (let i = 0; i < results.length; i++) {
              if (results[i].id && enrichMap.has(results[i].id)) {
                results[i] = enrichMap.get(results[i].id);
              }
            }
          }
        }
      } catch (enrichErr) {
        console.warn('[REST POST] Select enrichment failed:', enrichErr.message);
      }
    }

    await client.query('COMMIT');

    const prefer2 = req.headers.prefer || '';
    if (prefer2.includes('return=representation')) {
      const acceptHeader = req.headers.accept || '';
      if (acceptHeader.includes('vnd.pgrst.object+json')) {
        if (results.length === 0) {
          return res.status(406).json({
            message: 'JSON object requested, multiple (or no) rows returned',
            code: 'PGRST116',
            details: 'The result contains 0 rows',
            hint: null,
          });
        }
        return res.status(201).json(results[0]);
      }
      return res.status(201).json(rows.length === 1 ? results[0] : results);
    }
    res.status(201).json(results);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[REST POST]', err.message, '| table:', req.params.table, '| code:', err.code);
    const pgMsg = err.status ? err.message : 'Operation rejected';
    const pgCode = err.code || 'REST_ERROR';
    res.status(err.status || 400).json({ message: pgMsg, error: pgMsg, code: pgCode, details: null, hint: err.hint || null });
  } finally {
    await resetJwtClaims(client);
    client.release();
  }
}

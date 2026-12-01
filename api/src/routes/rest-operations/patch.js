import { gatewayPool as pool } from '../../gateway-db.js';
import { setJwtClaims, resetJwtClaims, parseScopedFilters } from '../rest-utils.js';
import { applyGalleryUpdateValues } from '../../security/gallery-rest-policy.js';
import { assertRestMutationAccess } from './access.js';
import { getMutationColumns } from './columns.js';
import { applyMutationScopes } from './scope.js';

export async function handlePatch(req, res) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setJwtClaims(client, req.user);
    const table = await assertRestMutationAccess(client, req, 'update');
    const updates = applyGalleryUpdateValues(req.params.table, req.body, req.user);
    const cols = getMutationColumns(req.params.table, updates, req.user, 'update');
    if (cols.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No valid columns' }); }

    const setClauses = [];
    const setParams = [];
    let idx = 1;

    for (const col of cols) {
      const val = updates[col];
      if (val !== null && typeof val === 'object') {
        setClauses.push(`"${col}" = $${idx++}::jsonb`);
        setParams.push(JSON.stringify(val));
      } else {
        setClauses.push(`"${col}" = $${idx++}`);
        setParams.push(val);
      }
    }

    const { where, params: filterParams } = parseScopedFilters(req.query,req.params.table,req.user);
    const adjustedWhere = where.replace(/\$(\d+)/g, (_, n) => `$${parseInt(n) + idx - 1}`);
    const scoped = applyMutationScopes(
      adjustedWhere, filterParams, req.params.table, req.user, 'update', setParams.length,
    );
    const sql = `UPDATE ${table} SET ${setClauses.join(', ')} ${scoped.where} RETURNING *`;
    const result = await client.query(sql, [...setParams, ...scoped.params]);

    await client.query('COMMIT');

    const prefer = req.headers.prefer || '';
    if (prefer.includes('return=representation')) {
      const acceptHeader = req.headers.accept || '';
      if (acceptHeader.includes('vnd.pgrst.object+json')) {
        if (result.rows.length === 0) {
          return res.status(406).json({
            message: 'JSON object requested, multiple (or no) rows returned',
            code: 'PGRST116',
            details: 'The result contains 0 rows',
            hint: null,
          });
        }
        return res.json(result.rows[0]);
      }
      return res.json(result.rows);
    }
    res.status(204).end();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[REST PATCH]', err.message, '| table:', req.params.table, '| code:', err.code);
    const pgMsg = err.status ? err.message : 'Operation rejected';
    const pgCode = err.code || 'REST_ERROR';
    res.status(err.status || 400).json({ message: pgMsg, error: pgMsg, code: pgCode, details: null, hint: err.hint || null });
  } finally {
    await resetJwtClaims(client);
    client.release();
  }
}

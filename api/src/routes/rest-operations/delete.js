import { gatewayPool as pool } from '../../gateway-db.js';
import { setJwtClaims, resetJwtClaims, parseScopedFilters } from '../rest-utils.js';
import { markTrackDeleteError } from '../../security/music-rest-write-policy.js';
import { assertRestMutationAccess } from './access.js';
import { applyMutationScopes } from './scope.js';

export async function handleDelete(req, res) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setJwtClaims(client, req.user);
    const table = await assertRestMutationAccess(client, req, 'delete');
    const { where, params } = parseScopedFilters(req.query,req.params.table,req.user);
    if (!where) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Filters required for DELETE' });
    }
    const scoped = applyMutationScopes(where, params, req.params.table, req.user, 'delete');
    const sql = `DELETE FROM ${table} ${scoped.where} RETURNING *`;
    const result = await client.query(sql, scoped.params);

    await client.query('COMMIT');

    const prefer = req.headers.prefer || '';
    if (prefer.includes('return=representation')) {
      const acceptHeader = req.headers.accept || '';
      if (acceptHeader.includes('vnd.pgrst.object+json')) {
        return res.json(result.rows[0] || null);
      }
      return res.json(result.rows);
    }
    res.status(204).end();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[REST DELETE]', err.message, '| table:', req.params.table, '| code:', err.code);
    markTrackDeleteError(err);
    const pgMsg = err.status ? err.message : 'Operation rejected';
    const pgCode = err.code || 'REST_ERROR';
    res.status(err.status || 400).json({ message: pgMsg, error: pgMsg, code: pgCode, details: null, hint: err.hint || null });
  } finally {
    await resetJwtClaims(client);
    client.release();
  }
}

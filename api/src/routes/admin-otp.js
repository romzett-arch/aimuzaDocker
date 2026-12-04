import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { issueAdminCode } from '../services/admin-otp.js';

const router = Router();

// Выпуск одноразового кода для действий администратора: только super_admin, код уходит в личный
// чат MAX, привязанный к аккаунту. subject — предмет действия (например, target_user_id).
router.post('/admin-otp', requireAuth, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.user.role !== 'authenticated' || !req.user.is_super_admin) return res.sendStatus(403);
  const { purpose, subject = '' } = req.body ?? {};
  try {
    const [status, result] = await issueAdminCode(req.user.id, purpose, subject);
    if (status === 429) res.set('Retry-After', String(result.retryAfterSeconds));
    return res.status(status).json(result);
  } catch (error) { next(error); }
});

export default router;

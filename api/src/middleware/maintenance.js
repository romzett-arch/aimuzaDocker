/**
 * Maintenance Mode Middleware
 * Blocks write operations (POST/PATCH/DELETE) for non-admin users during maintenance.
 * Caches maintenance status and whitelist to avoid DB queries on every request.
 */
import { pool } from '../db.js';
import { isCoreAdmin } from '../security/core-rest-policy.js';

let maintenanceActive = false;
let whitelistedUserIds = new Set();
let lastCheck = 0;
let refreshInFlight;
const CHECK_INTERVAL_MS = 10_000;

async function refreshMaintenanceStatus() {
  if (refreshInFlight) return refreshInFlight;
  const now = Date.now();
  if (now - lastCheck < CHECK_INTERVAL_MS) return;
  lastCheck = now;

  refreshInFlight = (async () => {
    try {
      const { rows } = await pool.query(
        `SELECT public.is_maintenance_active() AS active,
          ARRAY(SELECT user_id::text FROM public.maintenance_whitelist) AS whitelist`
      );
      maintenanceActive = rows[0]?.active === true;
      whitelistedUserIds = new Set(rows[0]?.whitelist ?? []);
    } catch (err) {
      console.error('[Maintenance] Status check failed:', err.message);
      maintenanceActive = true;
      whitelistedUserIds = new Set();
    } finally {
      refreshInFlight = undefined;
    }
  })();
  return refreshInFlight;
}

/**
 * Blocks mutating requests (POST/PATCH/DELETE) during maintenance
 * for non-admin, non-whitelisted, non-service-role users.
 *
 * Allows:
 *  - GET/HEAD/OPTIONS (read-only)
 *  - service_role requests (internal)
 *  - admin / super_admin users
 *  - whitelisted users
 *  - /auth/v1/token (login must always work)
 *  - /functions/v1/maintenance-status (status check must always work)
 */
export async function maintenanceGuard(req, res, next) {
  // Read-only methods always pass
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  if (isCoreAdmin(req.user) && [
    '/rest/v1/settings', '/rest/v1/maintenance_whitelist', '/rest/v1/rpc/admin_set_maintenance_access',
  ].includes(req.path)) {
    res.once('finish', () => {
      if (res.statusCode < 400) lastCheck = 0;
    });
  }

  if ([
    '/auth/v1/token', '/auth/v1/logout', '/auth/v1/recover',
    '/functions/v1/maintenance-status', '/rest/v1/rpc/get_site_maintenance_status',
  ].includes(req.path)) return next();
  if (req.path.includes('/send-auth-email')) return next();

  await refreshMaintenanceStatus();

  if (!maintenanceActive) return next();

  // Site sign-in stays available for linked accounts. Exchanges begun before maintenance
  // also pass through this gate and cannot create an account while the flag is active.
  const oauthStep = /^\/auth\/v1\/(?:vkid|yandex)\/(start|exchange)$/.exec(req.path)?.[1];
  if (req.method === 'POST' && oauthStep && req.body?.destination === 'site') {
    req.maintenanceLoginOnly = true;
    if (oauthStep === 'start') req.body.loginOnly = true;
    return next();
  }

  // External service callbacks must always pass (Suno, Robokassa, YooKassa, etc.)
  const CALLBACK_PATHS = [
    '/suno-callback', '/suno-cover-callback', '/suno-video-callback',
    '/lyrics-callback', '/wav-callback', '/promo-video-callback',
    '/robokassa-callback', '/yookassa-callback',
  ];
  if (CALLBACK_PATHS.some(p => req.path.includes(p))) return next();

  // Service role (inter-service calls) always allowed
  if (isCoreAdmin(req.user)) return next();

  // Whitelisted users pass
  if (req.user && whitelistedUserIds.has(req.user.id)) return next();

  // Allow read-only notifications updates (mark as read)
  if (req.path.includes('/notifications') && req.method === 'PATCH') return next();

  // Block everything else
  console.warn(`[Maintenance] Blocked ${req.method} ${req.path} for user=${req.user?.id || 'anon'} app_role=${req.user?.app_role || 'none'}`);
  return res.status(503).json({
    error: 'Service is under maintenance',
    code: 'MAINTENANCE_MODE',
    message: 'Сервис на техобслуживании. Попробуйте позже.',
  });
}

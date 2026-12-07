import './security/safe-logging.js';
/**
 * AI Planet Sound — API Server
 * Замена Supabase PostgREST + GoTrue Auth
 * 
 * Эндпоинты:
 *   POST   /auth/signup          — регистрация
 *   POST   /auth/login           — вход
 *   POST   /auth/logout          — выход
 *   GET    /auth/session         — текущая сессия
 *   POST   /auth/update-user     — обновление пароля/email
 *   GET    /rest/v1/:table       — SELECT (с фильтрами, сортировкой, пагинацией)
 *   POST   /rest/v1/:table       — INSERT
 *   PATCH  /rest/v1/:table       — UPDATE (с фильтрами)
 *   DELETE /rest/v1/:table       — DELETE (с фильтрами)
 *   POST   /rest/v1/rpc/:fn      — вызов RPC-функции
 *   POST   /storage/v1/object/:bucket/:path  — загрузка файла
 *   GET    /storage/v1/object/public/:bucket/:path — скачать публичный файл
 *   POST   /functions/v1/:name   — вызов Edge Function (проксирование в Deno)
 */
import express from 'express';
import voiceProfilesRouter from './routes/voice-profiles.js';
import { startVoiceProfileWorker } from './services/voice-profile-worker.js';
import { startLyricsRecovery } from './services/lyrics-recovery.js';
import { startSunoOrderRecovery } from './services/suno-order-recovery.js';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';

import { pool, testConnection } from './db.js';
import { testGatewayConnection } from './gateway-db.js';
import { createUploadBudget } from './security/upload-budget.js';
import { createReleasePackageUpload } from './security/release-package-upload.js';
import authRouter from './routes/auth.js';
import restRouter from './routes/rest.js';
import rpcRouter from './routes/rpc.js';
import storageRouter from './routes/storage.js';
import emailRouter from './routes/email.js';
import imageGenerationRouter from './routes/image-generation.js';
import { startImageRecovery } from './services/image-generation.js';
import functionsRouter from './routes/functions.js';
import studioRouter from './routes/studio.js';
import legalRouter from './routes/legal.js';
import maxChatRouter from './routes/max-chat.js';
import maxAdminRouter from './routes/max-admin.js';
import adminOtpRouter from './routes/admin-otp.js';
import { startLegalWorker } from './services/legal/worker.js';
import { authMiddleware, requireServiceRole } from './middleware/auth.js';
import { startMediaLifecycle, runMediaLifecycle } from './services/mediaLifecycle.js';
import { markTrackDeleteError } from './security/music-rest-write-policy.js';
import { maintenanceGuard } from './middleware/maintenance.js';
import { isStorageObjectUpload } from './security/storage-rate-limit.js';
import { blockedUserGuard } from './middleware/blocked-user.js';
import { startContestLifecycle } from './services/contestLifecycle.js';
import { startCommunityFeedScheduler } from './services/community-feed-scheduler.js';
import { startSubscriptionRenewal } from './services/subscription-renewal.js';
import {
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MS,
  getLoginAccountKey,
  isPasswordGrantRequest,
  shouldCountLoginFailure,
  skipLoginAccountLimiter,
} from './security/login-rate-limit.js';

dotenv.config();

const app = express();
const PORT = parseInt(process.env.API_PORT || '3000');

// Единственный nginx перед API задаёт X-Forwarded-For. Это нужно для
// корректного IP rate-limit и серверного антифрода голосования.
app.set('trust proxy', 1);

// Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
// CSP is meaningful for HTML documents, but browsers also enforce it when it
// is attached to an <audio> response. Public MP3 files must remain playable.
app.use('/storage/v1/object/public', (_req, res, next) => {
  res.removeHeader('Content-Security-Policy');
  next();
});
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost').split(',').map(s => s.trim());
app.use(cors({
  origin: ALLOWED_ORIGINS,
  credentials: true,
  exposedHeaders: ['Content-Range', 'X-Total-Count', 'X-Legal-Preview'],
}));
app.use(morgan((tokens,req,res)=>`${tokens.method(req,res)} ${req.path} ${tokens.status(req,res)} ${tokens['response-time'](req,res)} ms`));
// Reject abusive traffic and unauthenticated uploads before buffering the body.
app.use(rateLimit({windowMs:60000,limit:600,standardHeaders:true,legacyHeaders:false}));
app.use(authMiddleware);
app.use('/storage/v1/object',(req,res,next)=>{
  if (['POST','PUT','DELETE'].includes(req.method) && !req.user?.id) return res.status(401).json({error:'Authentication required'});
  next();
});
app.use('/storage/v1/object',createUploadBudget());
// Stream internal release ZIPs to disk before the general buffered body parser.
app.use('/storage/v1/object',createReleasePackageUpload());

// Raw body для storage uploads (POST/PUT, не multipart — иначе multer получит пустое тело)
// DELETE исключён — ему нужен JSON body (массив путей для удаления)
app.use('/storage/v1/object', express.raw({
  type: (req) => {
    if (req.method === 'DELETE') return false;
    const ct = (req.headers['content-type'] || '').toLowerCase();
    return !ct.includes('multipart');
  },
  limit: '100mb',
}));

// Raw body для multipart → functions proxy (чтобы передать файлы в Deno as-is)
app.use('/functions/v1', express.raw({
  type: (req) => (req.headers['content-type'] || '').toLowerCase().includes('multipart'),
  limit: '25mb',
}));

app.use(express.json({ limit: '256kb', strict: true }));
app.use(express.urlencoded({ extended: false, limit: '64kb', parameterLimit:100 }));

// Password brute-force protection. Successful logins do not consume the limit.
// Separate IP and account counters prevent simple IP/email rotation bypasses.
const loginLimiterBase = {
  windowMs: LOGIN_FAILURE_WINDOW_MS,
  limit: LOGIN_FAILURE_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: shouldCountLoginFailure,
  message: { error: 'Слишком много неудачных попыток входа. Попробуйте через 15 минут', code: 'LOGIN_ATTEMPTS_EXCEEDED' },
};
app.use('/auth/v1/token', rateLimit({
  ...loginLimiterBase,
  skip: (req) => !isPasswordGrantRequest(req),
}));
app.use('/auth/v1/token', rateLimit({
  ...loginLimiterBase,
  skip: skipLoginAccountLimiter,
  keyGenerator: getLoginAccountKey,
}));
app.use('/auth/v1/signup', rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: { error: 'Too many signup attempts, try again later' } }));
app.use('/auth/v1/recover', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Слишком много попыток. Попробуйте позже' } }));
app.use('/functions/v1/send-auth-email', rateLimit({ windowMs: 60 * 1000, max: 3, message: { error: 'Too many email requests, try again later' } }));
app.use('/functions/v1/verify-email-code', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many verification attempts' } }));

// JWT auth middleware (устанавливает req.user если токен валидный)

// REST/storage rate limiters AFTER auth — so keyGenerator can use req.user.id
const restMutationLimiter = rateLimit({ windowMs: 60 * 1000, max: 100, message: { error: 'Rate limit exceeded' }, keyGenerator: (req) => req.user?.id || req.ip });
const restReadLimiter = rateLimit({ windowMs: 60 * 1000, max: 600, message: { error: 'Rate limit exceeded' }, keyGenerator: (req) => req.user?.id || req.ip });
const storageLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, message: { error: 'Rate limit exceeded' }, keyGenerator: (req) => req.user?.id || req.ip });
// Коды подтверждения администратора — по аккаунту: чужие запросы не закрывают администратору выпуск кода.
const adminOtpLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, message: { error: 'Too many code requests, try again later', code: 'OTP_RATE_LIMIT' }, keyGenerator: (req) => req.user?.id || req.ip });
app.use('/rest/v1', (req, res, next) => {
  if (req.path.startsWith('/rpc/')) return next();
  ['POST','PATCH','DELETE'].includes(req.method) ? restMutationLimiter(req, res, next) : restReadLimiter(req, res, next);
});
app.use('/storage/v1/object', (req, res, next) => {
  isStorageObjectUpload(req.method, req.originalUrl) ? storageLimiter(req, res, next) : next();
});
app.use('/functions/v1/admin-otp', adminOtpLimiter);

// Maintenance mode guard — blocks writes for non-admin users during maintenance
app.use(maintenanceGuard);
app.use(blockedUserGuard);

// Healthcheck
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
app.post('/internal/media-cleanup', requireServiceRole, (_req, res) => {
  void runMediaLifecycle(true);
  res.status(202).json({ accepted: true, managed_by: 'media_lifecycle_worker' });
});

// Routes (порядок важен: rpc до rest, email до functions proxy)
app.use('/auth/v1', authRouter);
app.use('/rest/v1/rpc', rpcRouter);
app.use('/rest/v1', restRouter);
app.use('/storage/v1', storageRouter);
app.use('/studio/v1', studioRouter);
app.use('/api/legal', legalRouter);
app.use('/api/max', maxChatRouter);
app.use('/functions/v1', maxAdminRouter);
app.use('/functions/v1', adminOtpRouter);    // Код подтверждения действий администратора (в Node.js, не Deno)
app.use('/functions/v1', emailRouter);       // Email — обрабатывается в Node.js (не Deno)
app.use('/functions/v1', imageGenerationRouter);
app.use('/functions/v1/voice-profiles', voiceProfilesRouter);
app.use('/functions/v1', functionsRouter);    // Остальные функции — проксируются в Deno

app.use((err, req, res, next) => {
  markTrackDeleteError(err);
  console.error('[API Error]', err.message, err.stack?.split('\n')[1]);
  const status = err.status || 500;
  res.status(status).json({
    error: status >= 500 ? 'Internal Server Error' : (err.message || 'Error'),
    code: err.code || 'INTERNAL_ERROR',
  });
});

// Start
async function start() {
  await testConnection();
  await testGatewayConnection();
  const server=app.listen(PORT, '0.0.0.0', () => {
    console.log(`[API] aimuza-api listening on :${PORT}`);
    startContestLifecycle();
    startCommunityFeedScheduler();
    startSubscriptionRenewal();
    startMediaLifecycle();
    startLyricsRecovery();
    startSunoOrderRecovery();
    startVoiceProfileWorker();
    startImageRecovery();
    startLegalWorker();
  });
  server.requestTimeout=120000;
  server.headersTimeout=15000;
  server.maxConnections=1000;
  server.maxRequestsPerSocket=100;
}

start().catch(err => {
  console.error('[API] Failed to start:', err);
  process.exit(1);
});

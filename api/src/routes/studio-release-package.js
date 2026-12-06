import { pool } from '../db.js';
import { loadPaidReleaseCover } from '../services/distribution-cover.js';

const cleanText = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const validUuid = (value) => typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);

export async function prepareStudioReleasePackage(req, res, next) {
  try {
    const trackId = cleanText(req.body?.trackId, 64);
    const title = cleanText(req.body?.title, 100);
    const performer = cleanText(req.body?.performer, 80);
    const author = cleanText(req.body?.author, 80);
    const genre = cleanText(req.body?.genre, 80);
    const hasLyrics = req.body?.hasLyrics === true;
    const includeDeposit = req.body?.includeDeposit === true;
    const usePromoDeposit = req.body?.usePromoDeposit === true;
    const usePromoRelease = req.body?.usePromoRelease === true;
    const moveToMyReleases = req.body?.moveToMyReleases !== false;
    const coverId = req.body?.coverId;
    if (!validUuid(trackId)) return res.status(400).json({ error: 'Некорректный идентификатор трека' });
    if (!title || !performer || !author || !genre) return res.status(400).json({ error: 'Заполните название, автора, исполнителя и жанр' });

    // Право на сборку проверяется до любого изменения трека или списания за
    // депонирование — так же, как в рабочем пространстве сайта. Без подписки
    // действует дневная квота тарифа, промо-бонус расходуется после неё.
    const access = await pool.query(
      'SELECT public.release_package_quota($1,$2) AS quota, CASE WHEN $3 THEN public.promo_release_access($1,$2,false) ELSE false END AS promo',
      [req.user.id, trackId, usePromoRelease],
    );
    const daily = access.rows[0]?.quota || {};
    if (daily.allowed !== true && !access.rows[0]?.promo) {
      const limit = daily.limit ? ` (${daily.limit} в сутки на тарифе «Новичок»)` : '';
      return res.status(403).json({
        error: `Дневной лимит релиз-пакетов исчерпан${limit}. Без ограничений — на тарифе «Музыкант» и выше.`,
        code: 'release_package_daily_limit_reached',
      });
    }

    const track = await pool.query(
      "SELECT id FROM public.tracks WHERE id = $1 AND user_id = $2 AND status = 'completed'",
      [trackId, req.user.id],
    );
    if (!track.rows[0]) return res.status(404).json({ error: 'Готовый трек не найден' });

    const denoUrl = process.env.DENO_FUNCTIONS_URL;
    const authorization = req.get('authorization');
    if (!denoUrl || !authorization) return res.status(503).json({ error: 'Сервис подготовки релиз-пакета временно недоступен' });

    if (!validUuid(coverId) || !(await loadPaidReleaseCover(req.user.id, coverId, trackId))) {
      return res.status(400).json({ error: 'Выберите оплаченную обложку релиза 3000 × 3000 или сгенерируйте новую' });
    }

    // То же обновление карточки, которое сайт делает перед вызовом Edge Function.
    await pool.query(
      `UPDATE public.tracks
       SET title = $1, performer_name = $2, music_author = $3,
           lyrics_author = CASE WHEN $4 THEN $3 ELSE lyrics_author END
       WHERE id = $5 AND user_id = $6`,
      [title, performer, author, hasLyrics, trackId, req.user.id],
    );

    const response = await fetch(`${denoUrl.replace(/\/$/, '')}/functions/v1/generate-release-package`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: JSON.stringify({
        track_id: trackId,
        release_title: title,
        performer_name: performer,
        author_name: author,
        release_genre: genre,
        has_lyrics: hasLyrics,
        include_deposit: includeDeposit,
        create_deposit: includeDeposit,
        use_deposit_promo: usePromoDeposit,
        move_to_my_releases: moveToMyReleases,
        cover_id: coverId,
        force_regenerate: true,
        use_promo: usePromoRelease,
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok && moveToMyReleases && typeof result.zip_url === 'string') {
      await pool.query(
        `UPDATE public.tracks
         SET is_in_my_releases = TRUE, moved_to_my_releases_at = NOW(),
             is_public = FALSE, is_release_candidate = FALSE
         WHERE id = $1 AND user_id = $2`,
        [trackId, req.user.id],
      );
    }
    return res.status(response.status).json(result);
  } catch (error) { next(error); }
}

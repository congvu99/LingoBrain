/* API cho game PC (bắn cá) dùng chung tài khoản LingoBrain. Game KHÔNG ghi SM-2: chỉ đọc lịch ôn và gửi sự kiện.
   POST /api/game/events   (auth) lô ≤ 200 sự kiện → bảng game_events, gửi lại cùng lô không nhân đôi
   GET  /api/game/snapshot (auth) lịch ôn rút gọn {id: {ivl, due, state, reps, lapses}} — chỉ đọc
   GET  /api/game/weak-words?days=14&after=<cursor> (auth) từ chơi sai có sự kiện mới hơn con trỏ → web đẩy lên đầu phiên ôn.
        Con trỏ = game_events.id (server cấp, tăng dần) — không dùng played_at vì đồng hồ máy game có thể lệch.
   createGameEventRoutes({ pool, now, log }) → { events(req, userId), snapshot(userId), weakWords(req, userId), limiters }
   Không log nội dung sự kiện. */
const { createRateLimiter, readJsonBody } = require('./request-guards.js');

// Giá trị số lưu DB (khớp CHECK trong schema.sql): không đổi số cũ, chỉ thêm ở cuối
const GAME_OUTCOME = Object.freeze({ CORRECT: 1, WRONG: 2, ESCAPED: 3 });
const GAME_MODE = Object.freeze({ AIM_MEANING: 1, TYPE_BOSS: 2, LISTEN: 3, TYPE_WORD: 4 });

const BODY_MAX = 64 * 1024, BATCH_MAX = 200, WEAK_MAX = 200;
const RESPONSE_MS_MAX = 600000;
const DAY_MS = 86400000;
const PAST_MAX_MS = 30 * DAY_MS, FUTURE_MAX_MS = DAY_MS;   // game offline lâu vẫn gửi được; lệch đồng hồ ±1 ngày
const RETAIN_DAYS = 90, DAYS_DEFAULT = 14, DAYS_MAX = 90;
const WORD_ID = /^[A-Za-z0-9_-]{1,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SRS_STATES = ['new', 'learning', 'review', 'relearn'];

function badRequest(error) { const e = new Error(error); e.status = 400; e.body = { error }; return e; }
const inEnum = (v, en) => Object.values(en).indexOf(v) >= 0;
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// 1 sự kiện đúng cấu trúc → bản sạch; sai cấu trúc → null (cả lô bị từ chối: lỗi phía game, không phải mạng).
// Thời điểm ngoài cửa sổ KHÔNG làm hỏng lô (xem inWindow) — lô offline cũ / đồng hồ lệch vẫn gửi được phần còn lại.
function cleanEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (typeof e.id !== 'string' || !UUID.test(e.id)) return null;
  if (typeof e.wordId !== 'string' || !WORD_ID.test(e.wordId)) return null;
  if (!inEnum(e.outcome, GAME_OUTCOME) || !inEnum(e.mode, GAME_MODE)) return null;
  if (!Number.isInteger(e.playedAt)) return null;
  const confused = e.confusedWith == null ? null : e.confusedWith;
  if (confused !== null && (typeof confused !== 'string' || !WORD_ID.test(confused))) return null;
  const ms = e.responseMs == null ? null : e.responseMs;
  if (ms !== null && !intIn(ms, 0, RESPONSE_MS_MAX)) return null;
  return { id: e.id.toLowerCase(), wordId: e.wordId, outcome: e.outcome, mode: e.mode, confusedWith: confused, responseMs: ms, playedAt: e.playedAt };
}

const inWindow = (e, nowMs) => e.playedAt >= nowMs - PAST_MAX_MS && e.playedAt <= nowMs + FUTURE_MAX_MS;

function parseEvents(body) {
  const list = body && body.events;
  if (!Array.isArray(list) || !list.length || list.length > BATCH_MAX) throw badRequest('Cần 1–' + BATCH_MAX + ' sự kiện');
  const out = list.map(cleanEvent);
  if (out.some(e => !e)) throw badRequest('Sự kiện sai định dạng');
  return out;
}

// srs trong progress.data → bản rút gọn cho game; bản ghi hỏng bị bỏ qua (không làm hỏng cả snapshot)
function toSnapshot(srs) {
  const out = {};
  if (!srs || typeof srs !== 'object') return out;
  for (const [id, r] of Object.entries(srs)) {
    if (!WORD_ID.test(id) || !r || typeof r !== 'object' || SRS_STATES.indexOf(r.state) < 0) continue;
    out[id] = { ivl: Number(r.ivl) || 0, due: Number(r.due) || 0, state: r.state, reps: Number(r.reps) || 0, lapses: Number(r.lapses) || 0 };
  }
  return out;
}

function parseDays(url) {
  const m = /[?&]days=(\d{1,3})(?:&|$)/.exec(url || '');
  if (!m) return DAYS_DEFAULT;
  return Math.min(DAYS_MAX, Math.max(1, Number(m[1])));
}

function parseAfter(url) {
  const m = /[?&]after=(\d{1,15})(?:&|$)/.exec(url || '');
  return m ? Number(m[1]) : 0;
}

function createGameEventRoutes({ pool, now = Date.now, log = console.log }) {
  const posts = createRateLimiter({ limit: 30, windowMs: 60000, maxKeys: 10000 });   // lô / user / phút
  const reads = createRateLimiter({ limit: 20, windowMs: 60000, maxKeys: 10000 });   // snapshot đọc cả progress.data / user / phút
  let lastPurge = 0;

  // dọn sự kiện cũ tối đa 1 lần/ngày, chạy nền — lỗi chỉ log, không làm hỏng request
  function maybePurge(nowMs) {
    if (nowMs - lastPurge < DAY_MS) return;
    lastPurge = nowMs;
    pool.query(`DELETE FROM game_events WHERE played_at < now() - make_interval(days => $1::int)`, [RETAIN_DAYS])
      .catch(e => log('game_events purge lỗi: ' + e.message));
  }

  async function events(req, userId) {
    const nowMs = now();
    if (!posts.hit(String(userId), nowMs)) return [429, { error: 'Gửi quá dày, đợi 1 phút' }];
    const list = parseEvents(await readJsonBody(req, BODY_MAX));
    // quá cũ / ở tương lai, hoặc từ đã bị gỡ khỏi bộ → bỏ qua (không 400), để hàng đợi offline của game không kẹt mãi một lô
    const timely = list.filter(e => inWindow(e, nowMs));
    const ids = [...new Set(timely.map(e => e.wordId))];
    const known = ids.length
      ? new Set((await pool.query('SELECT id FROM words WHERE id = ANY($1::text[])', [ids])).rows.map(r => r.id))
      : new Set();
    const keep = timely.filter(e => known.has(e.wordId));
    let accepted = 0;
    if (keep.length) {
      const r = await pool.query(
        `INSERT INTO game_events (user_id, client_event_id, word_id, outcome, mode, confused_with, response_ms, played_at)
         SELECT $1::int, * FROM unnest($2::uuid[], $3::text[], $4::smallint[], $5::smallint[], $6::text[], $7::int[], $8::timestamptz[])
         ON CONFLICT (user_id, client_event_id) DO NOTHING`,
        [userId, keep.map(e => e.id), keep.map(e => e.wordId), keep.map(e => e.outcome), keep.map(e => e.mode),
          keep.map(e => e.confusedWith), keep.map(e => e.responseMs), keep.map(e => new Date(e.playedAt).toISOString())]);
      accepted = r.rowCount || 0;
    }
    maybePurge(nowMs);
    return [200, { accepted, duplicate: keep.length - accepted, skipped: list.length - keep.length }];
  }

  async function snapshot(userId) {
    if (!reads.hit(String(userId), now())) return [429, { error: 'Tải lịch ôn quá dày, đợi 1 phút' }];
    const r = await pool.query(`SELECT data->'srs' AS srs FROM progress WHERE user_id = $1`, [userId]);
    return [200, { srs: toSnapshot(r.rows.length ? r.rows[0].srs : null), at: now() }];
  }

  async function weakWords(req, userId) {
    const days = parseDays(req.url), after = parseAfter(req.url);
    const r = await pool.query(
      `SELECT word_id,
              max(id) FILTER (WHERE outcome <> $3::smallint) AS last_wrong_id,
              count(*) FILTER (WHERE outcome <> $3::smallint) AS wrong,
              count(*) FILTER (WHERE outcome = $3::smallint) AS correct,
              max(played_at) FILTER (WHERE outcome <> $3::smallint) AS last_wrong,
              array_remove(array_agg(DISTINCT confused_with), NULL) AS confused
         FROM game_events
        WHERE user_id = $1 AND played_at > now() - make_interval(days => $2::int)
        GROUP BY word_id
       HAVING coalesce(max(id) FILTER (WHERE outcome <> $3::smallint), 0) > $4::bigint
        ORDER BY last_wrong_id DESC
        LIMIT ${WEAK_MAX}`, [userId, days, GAME_OUTCOME.CORRECT, after]);
    // sắp giảm dần theo last_wrong_id → dòng đầu mang con trỏ lớn nhất
    const words = r.rows.map(x => ({ id: x.word_id, wrong: Number(x.wrong), correct: Number(x.correct),
      lastWrongAt: new Date(x.last_wrong).getTime(), lastWrongId: Number(x.last_wrong_id), confusedWith: x.confused || [] }));
    return [200, { days, cursor: words.length ? words[0].lastWrongId : after, words }];
  }

  return { events, snapshot, weakWords, limiters: [posts, reads] };
}

module.exports = { createGameEventRoutes, GAME_OUTCOME, GAME_MODE, cleanEvent, inWindow, parseEvents, toSnapshot, parseDays, parseAfter };

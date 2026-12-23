/* Từ chơi sai trong game PC (bắn cá) → đầu phiên ôn của web, qua GET /api/game/weak-words.
   Ranh giới như game trong app: KHÔNG ghi srs, chỉ đi qua kênh gameMiss + hàng đợi đang chạy.
   Con trỏ (game_events.id do server cấp) lưu theo từng tài khoản trên máy (K_GAME_WEAK_CURSOR, không đồng bộ):
   mỗi lần sai chỉ đẩy 1 lần, không phụ thuộc đồng hồ máy chơi game. Phần thuần: pickWeakIds (test Node). */
const K_GAME_WEAK_CURSOR = 'eng.gameweakcursor.v1';
const GAME_WEAK_PULL_GAP = 5 * 60000, GAME_WEAK_TIMEOUT = 15000, GAME_WEAK_DAYS = 14;
let gameWeakLastPull = 0;

/* words: server trả sắp giảm dần theo lần sai mới nhất. Lấy tối đa max từ mới nhất, trả theo thứ tự cũ → mới
   để addMiss giữ từ sai gần nhất ở cuối; giới hạn như gameMiss để không nhồi cả trăm từ vào phiên đang chạy. */
function pickWeakIds(words, max) {
  return (Array.isArray(words) ? words : [])
    .filter(w => w && typeof w.id === 'string')
    .slice(0, max)
    .map(w => w.id)
    .reverse();
}

async function fetchGameWeakWords(token, after) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), GAME_WEAK_TIMEOUT);
  try {
    const r = await fetch('/api/game/weak-words?days=' + GAME_WEAK_DAYS + '&after=' + after,
      { signal: ctl.signal, headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) return null;   // 404 = server cũ chưa có route, 401/429/5xx → lần sau thử lại
    const j = await r.json();
    return j && Array.isArray(j.words) && Number.isFinite(j.cursor) ? j : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}

/* Gọi sau mỗi lần đồng bộ thành công (cloud-sync-engine.js). Lỗi mạng không ảnh hưởng gì, không báo người dùng. */
async function pullGameWeakWords() {
  const auth = authInfo();
  if (!auth || Date.now() - gameWeakLastPull < GAME_WEAK_PULL_GAP) return;
  gameWeakLastPull = Date.now();
  const cursors = readJson(K_GAME_WEAK_CURSOR, {});
  const res = await fetchGameWeakWords(auth.token, Number(cursors[auth.username]) || 0);
  const now = authInfo();
  if (!res || !now || now.token !== auth.token) return;   // đổi tài khoản giữa chừng → bỏ kết quả của TK cũ
  pickWeakIds(res.words, MISS_MAX).forEach(id => {
    const r = srs[id];
    if (!r || r.state === 'new' || !deck.words.some(w => w.id === id)) return;   // như buildQueue: chỉ từ đã học, còn trong bộ
    gameMiss = addMiss(gameMiss, id);
    if (queue.indexOf(id) < 0 && (!cur || cur.id !== id)) queue.unshift(id);
  });
  save(K_GAMEMISS, gameMiss);
  cursors[auth.username] = res.cursor;
  writeJson(K_GAME_WEAK_CURSOR, cursors);
}

if (typeof module !== 'undefined') module.exports = { pickWeakIds };

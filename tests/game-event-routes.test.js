/* Test server/game-event-routes.js + đăng ký /api/game/* trong auth-and-sync-routes.js.
   Pool giả mô phỏng các câu SQL route dùng (words, progress, game_events). Chỉ chạy trong Node. */
describe('game event routes (Node)', () => {
  if (typeof require === 'undefined') { it('bỏ qua ngoài Node', () => assert.ok(true)); return; }
  const { createGameEventRoutes, cleanEvent, inWindow, parseEvents, toSnapshot, parseDays, parseAfter, GAME_OUTCOME, GAME_MODE } =
    require(path.join(ROOT, 'server', 'game-event-routes.js'));
  const { createApi } = require(path.join(ROOT, 'server', 'auth-and-sync-routes.js'));
  const { Readable } = require('stream');

  const NOW = Date.parse('2026-12-23T07:00:00Z');
  const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const ev = (n, extra) => Object.assign({ id: uuid(n), wordId: 'reckon', outcome: GAME_OUTCOME.WRONG, mode: GAME_MODE.AIM_MEANING, playedAt: NOW - 1000 }, extra);

  // game_events trong RAM, khoá (user_id, client_event_id) như UNIQUE trong schema.sql
  function fakePool(st) {
    st.events = st.events || new Map();
    return {
      async query(sql, p) {
        if (/FROM words/.test(sql)) return { rows: p[0].filter(id => ['reckon', 'stubborn'].indexOf(id) >= 0).map(id => ({ id })) };
        if (/INSERT INTO game_events/.test(sql)) {
          let n = 0;
          p[1].forEach((id, i) => {
            const k = p[0] + '|' + id;
            if (st.events.has(k)) return;
            st.events.set(k, { user: p[0], word: p[2][i], outcome: p[3][i], confused: p[5][i] }); n++;
          });
          return { rowCount: n };
        }
        if (/FROM progress/.test(sql)) return { rows: st.srs === undefined ? [] : [{ srs: st.srs }] };
        if (/DELETE FROM game_events/.test(sql)) { st.purged = (st.purged || 0) + 1; return { rowCount: 0 }; }
        if (/FROM game_events/.test(sql)) { st.weakArgs = p; return { rows: st.weakRows || [] }; }
        return { rows: [] };
      }
    };
  }
  function req(body, extra) {
    const r = Readable.from([Buffer.from(JSON.stringify(body))]);
    r.headers = { 'content-type': 'application/json' }; r.socket = { remoteAddress: '9.9.9.9', destroyed: false };
    return Object.assign(r, extra);
  }
  const make = st => createGameEventRoutes({ pool: fakePool(st), now: () => NOW, log: () => {} });

  it('enum giữ số cố định (lưu DB, khớp CHECK schema)', () => {
    assert.deepEqual(GAME_OUTCOME, { CORRECT: 1, WRONG: 2, ESCAPED: 3 });
    assert.deepEqual(GAME_MODE, { AIM_MEANING: 1, TYPE_BOSS: 2, LISTEN: 3, TYPE_WORD: 4 });
    const schema = fs.readFileSync(path.join(ROOT, 'server', 'schema.sql'), 'utf8');
    const checkMax = col => Number(new RegExp('CHECK \\(' + col + ' BETWEEN 1 AND (\\d+)\\)').exec(schema)[1]);
    assert.equal(checkMax('outcome'), Math.max(...Object.values(GAME_OUTCOME)));
    assert.equal(checkMax('mode'), Math.max(...Object.values(GAME_MODE)));
  });
  it('cleanEvent: nhận đúng cấu trúc, chặn id/từ/enum/kiểu sai', () => {
    assert.ok(cleanEvent(ev(1)));
    assert.equal(cleanEvent(ev(1, { confusedWith: 'stubborn', responseMs: 1200 })).confusedWith, 'stubborn');
    assert.equal(cleanEvent(ev(1, { id: 'not-a-uuid' })), null);
    assert.equal(cleanEvent(ev(1, { wordId: 'a b' })), null);
    assert.equal(cleanEvent(ev(1, { outcome: 9 })), null);
    assert.equal(cleanEvent(ev(1, { mode: '1' })), null);
    assert.equal(cleanEvent(ev(1, { mode: GAME_MODE.TYPE_WORD })).mode, 4);
    assert.equal(cleanEvent(ev(1, { mode: 5 })), null);
    assert.equal(cleanEvent(ev(1, { playedAt: '1' })), null);
    assert.equal(cleanEvent(ev(1, { responseMs: -1 })), null);
    assert.equal(cleanEvent(ev(1, { confusedWith: 5 })), null);
  });
  it('inWindow: 30 ngày qua … +1 ngày', () => {
    assert.ok(inWindow(ev(1), NOW));
    assert.ok(!inWindow(ev(1, { playedAt: NOW - 31 * 86400000 }), NOW));
    assert.ok(!inWindow(ev(1, { playedAt: NOW + 2 * 86400000 }), NOW));
  });
  it('parseEvents: lô rỗng, quá 200, có 1 sự kiện hỏng → 400', () => {
    const st = s => { try { parseEvents(s); return 0; } catch (e) { return e.status; } };
    assert.equal(st({ events: [] }), 400);
    assert.equal(st({ events: Array.from({ length: 201 }, (_, i) => ev(i)) }), 400);
    assert.equal(st({ events: [ev(1), ev(2, { outcome: 0 })] }), 400);
    assert.equal(st({ events: [ev(1)] }), 0);
  });
  it('toSnapshot: chỉ lấy ivl/due/state/reps/lapses, bỏ bản ghi hỏng, không lộ hist/sentences', () => {
    const s = toSnapshot({ reckon: { ef: 2.5, ivl: 3, due: 5, state: 'review', reps: 2, lapses: 1, hist: [{ t: 1 }], sentences: ['x'] },
      'bad id': { state: 'review' }, stubborn: { state: 'weird' }, give: null });
    assert.deepEqual(s, { reckon: { ivl: 3, due: 5, state: 'review', reps: 2, lapses: 1 } });
    assert.deepEqual(toSnapshot(null), {});
  });
  it('parseAfter: con trỏ số, thiếu/sai → 0', () => {
    assert.equal(parseAfter('/api/game/weak-words?days=14&after=123'), 123);
    assert.equal(parseAfter('/api/game/weak-words?after=-5'), 0);
    assert.equal(parseAfter('/api/game/weak-words'), 0);
  });
  it('parseDays: mặc định 14, kẹp 1–90', () => {
    assert.equal(parseDays('/api/game/weak-words'), 14);
    assert.equal(parseDays('/api/game/weak-words?days=7'), 7);
    assert.equal(parseDays('/api/game/weak-words?days=0'), 1);
    assert.equal(parseDays('/api/game/weak-words?days=500'), 90);
  });

  globalThis.__asyncTests = (globalThis.__asyncTests || []).concat([
    { name: 'game events: gửi lại cùng lô không nhân đôi; từ lạ bị bỏ qua (không 400)', fn: async () => {
      const st = {}, g = make(st);
      const batch = { events: [ev(1), ev(2, { wordId: 'stubborn', outcome: GAME_OUTCOME.CORRECT }), ev(3, { wordId: 'gone-word' }),
        ev(4, { playedAt: NOW - 40 * 86400000 })] };
      const [s1, b1] = await g.events(req(batch), 7);
      assert.equal(s1, 200);
      assert.deepEqual(b1, { accepted: 2, duplicate: 0, skipped: 2 }, 'sự kiện quá cũ không làm hỏng cả lô');
      const [, b2] = await g.events(req(batch), 7);
      assert.deepEqual(b2, { accepted: 0, duplicate: 2, skipped: 2 });
      assert.equal(st.events.size, 2);
      // cùng id sự kiện nhưng user khác là dòng riêng
      await g.events(req({ events: [ev(1)] }), 8);
      assert.equal(st.events.size, 3);
      assert.equal(st.purged, 1, 'dọn sự kiện cũ tối đa 1 lần/ngày');
    } },
    { name: 'game events: quá 30 lô/phút → 429', fn: async () => {
      const g = make({});
      for (let i = 0; i < 30; i++) assert.equal((await g.events(req({ events: [ev(i)] }), 7))[0], 200);
      assert.equal((await g.events(req({ events: [ev(99)] }), 7))[0], 429);
    } },
    { name: 'game snapshot: quá 20 lần/phút → 429', fn: async () => {
      const g = make({});
      for (let i = 0; i < 20; i++) assert.equal((await g.snapshot(7))[0], 200);
      assert.equal((await g.snapshot(7))[0], 429);
    } },
    { name: 'game snapshot: chưa có progress → srs rỗng; có → rút gọn', fn: async () => {
      assert.deepEqual((await make({}).snapshot(7))[1].srs, {});
      const [s, b] = await make({ srs: { reckon: { ivl: 1, due: 2, state: 'learning', reps: 1, lapses: 0, ef: 2.5 } } }).snapshot(7);
      assert.equal(s, 200);
      assert.deepEqual(b.srs, { reckon: { ivl: 1, due: 2, state: 'learning', reps: 1, lapses: 0 } });
    } },
    { name: 'game weak-words: truyền user/days/outcome/con trỏ đúng; con trỏ mới = id sai lớn nhất', fn: async () => {
      const st = { weakRows: [
        { word_id: 'reckon', last_wrong_id: '42', wrong: '3', correct: '1', last_wrong: new Date(NOW), confused: ['stubborn'] },
        { word_id: 'stubborn', last_wrong_id: '17', wrong: '1', correct: '0', last_wrong: new Date(NOW - 1000), confused: [] }] };
      const [s, b] = await make(st).weakWords({ url: '/api/game/weak-words?days=7&after=10' }, 7);
      assert.equal(s, 200);
      assert.deepEqual(st.weakArgs, [7, 7, GAME_OUTCOME.CORRECT, 10]);
      assert.equal(b.cursor, 42);
      assert.deepEqual(b.words[0], { id: 'reckon', wrong: 3, correct: 1, lastWrongAt: NOW, lastWrongId: 42, confusedWith: ['stubborn'] });
      const [, empty] = await make({}).weakWords({ url: '/api/game/weak-words?after=99' }, 7);
      assert.deepEqual(empty, { days: 14, cursor: 99, words: [] }, 'không có gì mới → giữ con trỏ');
    } },
    { name: 'createApi: /api/game/* cần token (401), sai phương thức 405', fn: async () => {
      const api = createApi({ pool: { async query() { return { rows: [] }; } }, isReady: () => true, trustHops: 0, log: () => {} });
      const call = async (method, url) => {
        const out = {};
        await api(req({ events: [ev(1)] }, { method, url }), { headersSent: false, writeHead(s) { out.status = s; }, end() {} }, false);
        return out.status;
      };
      assert.equal(await call('POST', '/api/game/events'), 401);
      assert.equal(await call('GET', '/api/game/snapshot'), 401);
      assert.equal(await call('GET', '/api/game/weak-words?days=7'), 401);
      assert.equal(await call('GET', '/api/game/events'), 405);
    } }
  ]);
});

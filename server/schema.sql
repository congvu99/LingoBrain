-- Schema LingoBrain — nguồn duy nhất. server/database.js chạy file này mỗi lần khởi động; tools/seed-database.js cũng dùng.
-- Mọi câu đều IF NOT EXISTS → chạy lại bao nhiêu lần cũng được.

-- Tài khoản + phiên + tiến độ đồng bộ
CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, username text UNIQUE NOT NULL, pass_hash text NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(), last_used_at timestamptz DEFAULT now());
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS progress (
  user_id int PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data jsonb NOT NULL, updated_at timestamptz DEFAULT now());

-- Bộ từ (seed từ words.json, thứ tự giữ bằng sort_order)
CREATE TABLE IF NOT EXISTS words (
  id text PRIMARY KEY, word text NOT NULL, ipa text NOT NULL DEFAULT '', pos text NOT NULL DEFAULT '',
  meaning text NOT NULL DEFAULT '', context text NOT NULL DEFAULT '', context_vi text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '', emoji text NOT NULL DEFAULT '', image text NOT NULL DEFAULT '',
  mnemonic text NOT NULL DEFAULT '', output_prompt text NOT NULL DEFAULT '',
  sort_order int NOT NULL, updated_at timestamptz DEFAULT now());

-- Audio index (seed từ audio/index.json): text đã chuẩn hoá → tên MP3 trong audio/. CHECK chặn đường dẫn lạ kể cả khi sửa tay.
CREATE TABLE IF NOT EXISTS audio_clips (
  text text PRIMARY KEY, file text NOT NULL CHECK (file ~ '^[0-9a-f]{12}\.mp3$'));

-- 1 dòng duy nhất: tên bộ, giọng đọc, hash nội dung 2 file nguồn (đổi hash → seed lại, API đổi ETag)
CREATE TABLE IF NOT EXISTS deck_meta (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), deck text NOT NULL, updated text NOT NULL DEFAULT '',
  voice text NOT NULL DEFAULT '', content_hash text NOT NULL, seeded_at timestamptz DEFAULT now());

-- Cache MP3 câu tự gõ qua /api/tts, key = sha256(giọng + '\n' + câu). Không lưu nguyên văn câu (chỉ hash).
CREATE TABLE IF NOT EXISTS tts_clips (
  key text PRIMARY KEY CHECK (key ~ '^[0-9a-f]{64}$'), voice text NOT NULL,
  mp3 bytea NOT NULL CHECK (octet_length(mp3) BETWEEN 1024 AND 307200), created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS tts_clips_created_at ON tts_clips (created_at);

-- Hội thoại nhập vai /api/dialogue: 1 dòng / user / ngày (ngày theo máy người dùng, server cho lệch ±1).
-- gen_count = số lần tạo thành công của dòng; hạn mức tính SUM trong 24h qua mọi dòng của user. Không log nội dung.
CREATE TABLE IF NOT EXISTS dialogues (
  user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, day date NOT NULL,
  data jsonb NOT NULL CHECK (octet_length(data::text) <= 32768),
  gen_count int NOT NULL DEFAULT 1 CHECK (gen_count >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, day));
CREATE INDEX IF NOT EXISTS dialogues_updated_at ON dialogues (updated_at);

-- Kết quả chơi từ game PC (bắn cá). Chỉ ghi sự kiện, KHÔNG đụng SM-2 trong progress.
-- outcome: 1=đúng, 2=sai, 3=cá/boss thoát khi đang gõ · mode: 1=bắn theo nghĩa, 2=gõ từ boss, 3=nghe, 4=chế độ gõ chữ — chỉ thêm số mới ở cuối.
-- (user_id, client_event_id) UNIQUE → game gửi lại cùng lô sau mất mạng không nhân đôi dòng.
CREATE TABLE IF NOT EXISTS game_events (
  id bigserial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_event_id uuid NOT NULL, word_id text NOT NULL,
  outcome smallint NOT NULL CHECK (outcome BETWEEN 1 AND 3), mode smallint NOT NULL CHECK (mode BETWEEN 1 AND 4),
  confused_with text, response_ms int CHECK (response_ms BETWEEN 0 AND 600000),
  played_at timestamptz NOT NULL, UNIQUE (user_id, client_event_id));
CREATE INDEX IF NOT EXISTS game_events_user_played ON game_events (user_id, played_at);

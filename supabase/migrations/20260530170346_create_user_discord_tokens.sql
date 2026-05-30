-- user_discord_tokens テーブルの作成
-- Discord OAuth の provider_token / provider_refresh_token を永続化する。
--
-- 背景:
-- Supabase は OAuth ログイン直後のセッションにのみ provider_token を載せ、
-- 自身の JWT をリフレッシュする際に provider_token を null にする。そのため
-- Web のログインセッションが有効でも Discord 連携が「無効」と判定され、
-- 「Discord連携が無効です。再度ログインしてください。」が頻発していた。
-- provider_refresh_token を保存しておき、必要に応じて Discord の OAuth2
-- トークンエンドポイントで access_token を再発行することで、再ログイン不要で
-- Discord API を呼び続けられるようにする。
--
-- アクセス制御:
-- refresh_token は秘匿情報のため、ics_feed_tokens と同じく RLS + SECURITY DEFINER
-- RPC 経由のみアクセス可能とする（直接の SELECT/INSERT/UPDATE ポリシーは付与しない）。

-- =============================================================================
-- 1. テーブル作成
-- =============================================================================
CREATE TABLE user_discord_tokens (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- 2. Row Level Security
-- =============================================================================
-- RLS を有効化するが、直接アクセス用のポリシーは一切付与しない。
-- 読み書きはすべて下記の SECURITY DEFINER 関数経由（auth.uid() スコープ）で行う。
ALTER TABLE user_discord_tokens ENABLE ROW LEVEL SECURITY;

-- pg_graphql / PostgREST 経由での露出を防ぐため anon の権限を剥奪（DIS-176 と同方針）
REVOKE ALL ON TABLE user_discord_tokens FROM anon;

-- =============================================================================
-- 3. RPC 関数: upsert_discord_tokens
-- =============================================================================
-- 呼び出しユーザー（auth.uid()）の Discord トークンを保存/更新する。
CREATE FUNCTION upsert_discord_tokens(
    p_access_token TEXT,
    p_refresh_token TEXT,
    p_expires_at TIMESTAMPTZ
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID := auth.uid();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: No authenticated user';
    END IF;

    INSERT INTO user_discord_tokens (
        user_id, access_token, refresh_token, expires_at, updated_at
    )
    VALUES (v_user_id, p_access_token, p_refresh_token, p_expires_at, now())
    ON CONFLICT (user_id) DO UPDATE
    SET access_token = EXCLUDED.access_token,
        refresh_token = EXCLUDED.refresh_token,
        expires_at = EXCLUDED.expires_at,
        updated_at = now();
END;
$$;

-- =============================================================================
-- 4. RPC 関数: get_discord_tokens
-- =============================================================================
-- 呼び出しユーザー（auth.uid()）の Discord トークンを取得する。
CREATE FUNCTION get_discord_tokens()
RETURNS TABLE (
    access_token TEXT,
    refresh_token TEXT,
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID := auth.uid();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: No authenticated user';
    END IF;

    RETURN QUERY
    SELECT t.access_token, t.refresh_token, t.expires_at
    FROM user_discord_tokens t
    WHERE t.user_id = v_user_id;
END;
$$;

-- =============================================================================
-- 5. 関数の実行権限
-- =============================================================================
-- 既定の PUBLIC への EXECUTE を剥奪し、authenticated にのみ付与する。
-- （anon が呼び出しても auth.uid() が NULL で例外になるが、明示的に制限する）
REVOKE ALL ON FUNCTION upsert_discord_tokens(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_discord_tokens() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION upsert_discord_tokens(TEXT, TEXT, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION get_discord_tokens() TO authenticated;

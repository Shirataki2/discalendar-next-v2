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
-- refresh_token は long-lived な秘匿情報であり、ブラウザクライアント（publishable
-- key の authenticated ロール）から到達できてはならない。そのため RLS を有効化した
-- 上で anon / authenticated の権限を完全に剥奪し、直接アクセス・PostgREST/pg_graphql
-- 経由のアクセスをすべて遮断する。読み書きは service-role キーを使うサーバー専用
-- クライアント（RLS をバイパス）からのみ行う（lib/supabase/admin.ts）。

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
-- RLS を有効化し、ポリシーは一切付与しない（= anon / authenticated からは全行不可視）。
ALTER TABLE user_discord_tokens ENABLE ROW LEVEL SECURITY;

-- 既定で付与される anon / authenticated のテーブル権限を剥奪する。
-- これにより PostgREST / pg_graphql 経由でテーブル・列・refresh_token が一切露出しない。
-- service-role はこの REVOKE の対象外であり、RLS をバイパスしてアクセスできる。
REVOKE ALL ON TABLE user_discord_tokens FROM anon, authenticated;

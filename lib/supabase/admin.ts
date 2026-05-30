import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * service-role キーを使ったサーバー専用 Supabase クライアント
 *
 * RLS をバイパスするため、ブラウザに到達してはならない秘匿テーブル
 * （user_discord_tokens など）へのサーバーサイド限定アクセスに使用する。
 * `import "server-only"` によりクライアントバンドルへの混入を防ぐ。
 *
 * SUPABASE_SERVICE_KEY が未設定の場合は null を返す（呼び出し側でフォールバック）。
 * セッションは保持しない（リクエスト間で共有可能なステートレスクライアント）。
 */
let cachedClient: SupabaseClient | null = null;

export function createAdminClient(): SupabaseClient | null {
  if (cachedClient) {
    return cachedClient;
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!(url && serviceKey)) {
    return null;
  }

  cachedClient = createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return cachedClient;
}

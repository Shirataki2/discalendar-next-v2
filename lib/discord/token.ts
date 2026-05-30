/**
 * Discord OAuth トークンの永続化・リフレッシュ
 *
 * Supabase は OAuth ログイン直後のセッションにしか provider_token を載せず、
 * 自身の JWT をリフレッシュする際に provider_token を破棄する。そのため
 * Web のログインセッションが有効でも Discord 連携が切れたように見え、
 * 「Discord連携が無効です。再度ログインしてください。」が頻発していた。
 *
 * このモジュールは provider_token / provider_refresh_token を user_discord_tokens
 * テーブル（SECURITY DEFINER RPC 経由）に保存し、有効期限が近づいたら
 * refresh_token で access_token を再発行することで、再ログイン不要で
 * Discord API を呼び続けられるようにする。
 *
 * 永続化済みトークンが無い場合（本機能導入前からのログインユーザー等）は、
 * セッションの provider_token にフォールバックしつつ、見つかれば次回以降のために
 * 永続化する（自動マイグレーション）。
 */
import { captureException } from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Discord OAuth2 トークンエンドポイント */
const DISCORD_TOKEN_ENDPOINT = "https://discord.com/api/v10/oauth2/token";

/** Discord アクセストークンのデフォルト有効期間（秒）。Discord の既定は7日。 */
const DEFAULT_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

/** 有効期限のこの秒数前になったら先行リフレッシュする（5分）。 */
const REFRESH_BUFFER_SECONDS = 5 * 60;

const MS_PER_SECOND = 1000;

type DiscordTokenRow = {
  access_token: string;
  refresh_token: string;
  expires_at: string;
};

type DiscordRefreshResponse = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
};

/**
 * Discord OAuth トークンを保存する。
 *
 * Supabase セッションには provider トークンの有効期限が含まれないため、
 * expiresInSeconds 未指定時は Discord 既定の7日を用いる。
 * エラーは握りつぶす（保存失敗で UI をブロックしない）。
 */
export async function storeDiscordTokens(
  supabase: SupabaseClient,
  params: {
    accessToken: string;
    refreshToken: string;
    expiresInSeconds?: number;
  }
): Promise<void> {
  try {
    const expiresAt = computeExpiresAt(
      params.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS
    );
    const { error } = await supabase.rpc("upsert_discord_tokens", {
      p_access_token: params.accessToken,
      p_refresh_token: params.refreshToken,
      p_expires_at: expiresAt,
    });
    if (error) {
      captureException(
        new Error(`[storeDiscordTokens] upsert failed: ${error.message}`)
      );
    }
  } catch (error) {
    captureException(error);
  }
}

/**
 * 有効な Discord アクセストークンを返す。
 *
 * 1. user_discord_tokens から取得。有効期限に余裕があればそのまま返す
 * 2. 有効期限が近ければ refresh_token で再発行し保存して返す
 * 3. 永続化済みトークンが無い/リフレッシュ失敗時はセッションの provider_token に
 *    フォールバックし、取得できれば次回以降のために永続化する
 *
 * すべて失敗した場合は null（呼び出し側で「再ログイン」を促す）。
 */
export async function getValidDiscordToken(
  supabase: SupabaseClient
): Promise<string | null> {
  const persisted = await readPersistedToken(supabase);

  if (persisted) {
    if (!isNearExpiry(persisted.expires_at)) {
      return persisted.access_token;
    }
    const refreshed = await refreshAndStore(supabase, persisted.refresh_token);
    if (refreshed) {
      return refreshed;
    }
    // リフレッシュ失敗時はセッションのトークンへフォールバック
  }

  return await fallbackToSessionToken(supabase);
}

/**
 * 永続化済みトークンを取得する。RPC 未適用・未認証等で失敗した場合は null。
 */
async function readPersistedToken(
  supabase: SupabaseClient
): Promise<DiscordTokenRow | null> {
  try {
    const { data, error } = await supabase.rpc("get_discord_tokens");
    if (error) {
      return null;
    }
    const row = (Array.isArray(data) ? data[0] : data) as
      | DiscordTokenRow
      | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * セッションの provider_token にフォールバックする。
 * 取得でき、refresh_token もあれば次回以降のために永続化する。
 */
async function fallbackToSessionToken(
  supabase: SupabaseClient
): Promise<string | null> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const accessToken = session?.provider_token ?? null;
    const refreshToken = session?.provider_refresh_token ?? null;

    if (accessToken && refreshToken) {
      await storeDiscordTokens(supabase, { accessToken, refreshToken });
    }

    return accessToken;
  } catch {
    return null;
  }
}

async function refreshAndStore(
  supabase: SupabaseClient,
  refreshToken: string
): Promise<string | null> {
  const refreshed = await refreshDiscordToken(refreshToken);
  if (!refreshed) {
    return null;
  }
  await storeDiscordTokens(supabase, {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token,
    expiresInSeconds: refreshed.expires_in,
  });
  return refreshed.access_token;
}

/**
 * Discord の OAuth2 トークンエンドポイントで refresh_token から
 * 新しいアクセストークンを取得する。
 *
 * DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET が未設定、または
 * refresh_token が失効している（invalid_grant 等）場合は null を返す。
 */
async function refreshDiscordToken(
  refreshToken: string
): Promise<DiscordRefreshResponse | null> {
  const clientId = process.env.DISCORD_CLIENT_ID;
  const clientSecret = process.env.DISCORD_CLIENT_SECRET;
  if (!(clientId && clientSecret)) {
    captureException(
      new Error(
        "[refreshDiscordToken] DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET is not configured"
      )
    );
    return null;
  }

  try {
    const response = await fetch(DISCORD_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });

    if (!response.ok) {
      // invalid_grant（refresh_token 失効）等。再ログインが必要。
      return null;
    }

    return (await response.json()) as DiscordRefreshResponse;
  } catch (error) {
    captureException(error);
    return null;
  }
}

function isNearExpiry(expiresAt: string): boolean {
  const expiresAtMs = new Date(expiresAt).getTime();
  if (Number.isNaN(expiresAtMs)) {
    return true;
  }
  return expiresAtMs - Date.now() <= REFRESH_BUFFER_SECONDS * MS_PER_SECOND;
}

function computeExpiresAt(expiresInSeconds: number): string {
  return new Date(Date.now() + expiresInSeconds * MS_PER_SECOND).toISOString();
}

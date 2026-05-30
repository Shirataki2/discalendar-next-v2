/**
 * Discord OAuth トークンの永続化・リフレッシュ
 *
 * Supabase は OAuth ログイン直後のセッションにしか provider_token を載せず、
 * 自身の JWT をリフレッシュする際に provider_token を破棄する。そのため
 * Web のログインセッションが有効でも Discord 連携が切れたように見え、
 * 「Discord連携が無効です。再度ログインしてください。」が頻発していた。
 *
 * このモジュールは provider_token / provider_refresh_token を user_discord_tokens
 * テーブルに保存し、有効期限が近づいたら refresh_token で access_token を
 * 再発行することで、再ログイン不要で Discord API を呼び続けられるようにする。
 *
 * refresh_token は long-lived な秘匿情報のため、テーブルアクセスは service-role の
 * サーバー専用クライアント（RLS バイパス）からのみ行い、ブラウザには露出させない。
 *
 * 永続化済みトークンが無い場合（本機能導入前からのログインユーザー等）は、
 * セッションの provider_token にフォールバックしつつ、見つかれば次回以降のために
 * 永続化する（自動マイグレーション）。
 */
import { captureException } from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";

/** Discord OAuth2 トークンエンドポイント */
const DISCORD_TOKEN_ENDPOINT = "https://discord.com/api/v10/oauth2/token";

/** user_discord_tokens テーブル名 */
const TOKEN_TABLE = "user_discord_tokens";

/** Discord アクセストークンのデフォルト有効期間（秒）。Discord の既定は7日。 */
const DEFAULT_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

/** 有効期限のこの秒数前になったら先行リフレッシュする（1時間）。 */
const REFRESH_BUFFER_SECONDS = 60 * 60;

/** Discord トークンエンドポイントへのリクエストタイムアウト（ミリ秒）。 */
const REFRESH_TIMEOUT_MS = 10_000;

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
  userId: string,
  params: {
    accessToken: string;
    refreshToken: string;
    expiresInSeconds?: number;
  }
): Promise<void> {
  try {
    const admin = createAdminClient();
    if (!admin) {
      return;
    }
    const expiresAt = computeExpiresAt(
      params.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS
    );
    const { error } = await admin.from(TOKEN_TABLE).upsert(
      {
        user_id: userId,
        access_token: params.accessToken,
        refresh_token: params.refreshToken,
        expires_at: expiresAt,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" }
    );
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
  supabase: SupabaseClient,
  userId: string
): Promise<string | null> {
  const persisted = await readPersistedToken(userId);

  if (persisted) {
    if (!isNearExpiry(persisted.expires_at)) {
      return persisted.access_token;
    }
    const refreshed = await refreshAndStore(userId, persisted.refresh_token);
    if (refreshed) {
      return refreshed;
    }
    // リフレッシュ失敗時はセッションのトークンへフォールバック
  }

  return await fallbackToSessionToken(supabase, userId);
}

/**
 * 永続化済みトークンを取得する。service-role クライアント未設定・未保存等で
 * 取得できない場合は null。
 */
async function readPersistedToken(
  userId: string
): Promise<DiscordTokenRow | null> {
  try {
    const admin = createAdminClient();
    if (!admin) {
      return null;
    }
    const { data, error } = await admin
      .from(TOKEN_TABLE)
      .select("access_token, refresh_token, expires_at")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) {
      return null;
    }
    return (data as DiscordTokenRow | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * セッションの provider_token にフォールバックする。
 * 取得でき、refresh_token もあれば次回以降のために永続化する。
 */
async function fallbackToSessionToken(
  supabase: SupabaseClient,
  userId: string
): Promise<string | null> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const accessToken = session?.provider_token ?? null;
    const refreshToken = session?.provider_refresh_token ?? null;

    if (accessToken && refreshToken) {
      await storeDiscordTokens(userId, { accessToken, refreshToken });
    }

    return accessToken;
  } catch {
    return null;
  }
}

async function refreshAndStore(
  userId: string,
  refreshToken: string
): Promise<string | null> {
  const refreshed = await refreshDiscordToken(refreshToken);
  if (!refreshed) {
    return null;
  }
  // NOTE: Discord の refresh_token は使い切り（rotation）。期限切れトークンを持つ
  // 複数のサーバーリクエストが同時に走ると、両方が同じ refresh_token で問い合わせ、
  // 後着の書き込みが先着の新 refresh_token を上書きして次回 invalid_grant になる
  // 可能性がある（先行リフレッシュのバッファを十分に取っているため低頻度・許容）。
  await storeDiscordTokens(userId, {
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
 * DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET が未設定（想定内の設定不足）の場合は
 * 警告ログのみで null を返す。refresh_token が失効している（invalid_grant 等）、
 * またはレスポンス形状が不正な場合も null を返す。
 */
async function refreshDiscordToken(
  refreshToken: string
): Promise<DiscordRefreshResponse | null> {
  const clientId = process.env.DISCORD_CLIENT_ID;
  const clientSecret = process.env.DISCORD_CLIENT_SECRET;
  if (!(clientId && clientSecret)) {
    console.warn(
      "[refreshDiscordToken] DISCORD_CLIENT_SECRET is not set. Discord token auto-refresh is disabled."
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
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });

    if (!response.ok) {
      // invalid_grant（refresh_token 失効）等。再ログインが必要。
      return null;
    }

    const json = (await response.json()) as Partial<DiscordRefreshResponse>;
    if (
      !(
        json.access_token &&
        json.refresh_token &&
        typeof json.expires_in === "number"
      )
    ) {
      captureException(
        new Error(
          "[refreshDiscordToken] unexpected response shape from Discord token endpoint"
        )
      );
      return null;
    }
    return json as DiscordRefreshResponse;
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

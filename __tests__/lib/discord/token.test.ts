/**
 * Discord トークン永続化・リフレッシュ（lib/discord/token.ts）のユニットテスト
 *
 * - 永続化済みトークンの利用
 * - 有効期限が近い場合の自動リフレッシュ
 * - リフレッシュ失敗時・未保存時のセッションフォールバック
 * - DISCORD_CLIENT_SECRET 未設定時の挙動
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
}));

import { getValidDiscordToken, storeDiscordTokens } from "@/lib/discord/token";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const HOUR_MS = 60 * 60 * 1000;

type TokenRow = {
  access_token: string;
  refresh_token: string;
  expires_at: string;
};

type SessionShape = {
  provider_token?: string | null;
  provider_refresh_token?: string | null;
} | null;

/** RPC の呼び出しを関数名でディスパッチする mock Supabase クライアントを生成する */
function createMockSupabase(opts: {
  persistedRow?: TokenRow | null;
  rpcError?: { message: string } | null;
  session?: SessionShape;
}) {
  const rpc = vi.fn((fnName: string) => {
    if (fnName === "get_discord_tokens") {
      if (opts.rpcError) {
        return Promise.resolve({ data: null, error: opts.rpcError });
      }
      const rows = opts.persistedRow ? [opts.persistedRow] : [];
      return Promise.resolve({ data: rows, error: null });
    }
    // upsert_discord_tokens
    return Promise.resolve({ data: null, error: null });
  });

  const getSession = vi.fn(() =>
    Promise.resolve({ data: { session: opts.session ?? null } })
  );

  return {
    client: { rpc, auth: { getSession } } as never,
    rpc,
    getSession,
  };
}

function isoFromNow(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

describe("getValidDiscordToken", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      DISCORD_CLIENT_ID: "client-id",
      DISCORD_CLIENT_SECRET: "client-secret",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("永続化済みトークンの有効期限に余裕があればそのまま返す", async () => {
    const { client, rpc } = createMockSupabase({
      persistedRow: {
        access_token: "stored-access",
        refresh_token: "stored-refresh",
        expires_at: isoFromNow(HOUR_MS),
      },
    });

    const token = await getValidDiscordToken(client);

    expect(token).toBe("stored-access");
    // リフレッシュ（fetch）も upsert も行われない
    expect(mockFetch).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("get_discord_tokens");
  });

  it("有効期限が近い場合は refresh_token で再発行し保存する", async () => {
    const { client, rpc } = createMockSupabase({
      persistedRow: {
        access_token: "old-access",
        refresh_token: "old-refresh",
        expires_at: isoFromNow(-HOUR_MS), // 期限切れ
      },
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 604_800,
        }),
    });

    const token = await getValidDiscordToken(client);

    expect(token).toBe("new-access");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // 新しいトークンが upsert される
    expect(rpc).toHaveBeenCalledWith(
      "upsert_discord_tokens",
      expect.objectContaining({
        p_access_token: "new-access",
        p_refresh_token: "new-refresh",
      })
    );
  });

  it("リフレッシュ失敗時はセッションの provider_token にフォールバックする", async () => {
    const { client } = createMockSupabase({
      persistedRow: {
        access_token: "old-access",
        refresh_token: "old-refresh",
        expires_at: isoFromNow(-HOUR_MS),
      },
      session: {
        provider_token: "session-access",
        provider_refresh_token: "session-refresh",
      },
    });
    // Discord が refresh_token を拒否（失効）
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400 });

    const token = await getValidDiscordToken(client);

    expect(token).toBe("session-access");
  });

  it("永続化トークンが無ければセッションにフォールバックし、保存する", async () => {
    const { client, rpc } = createMockSupabase({
      persistedRow: null,
      session: {
        provider_token: "session-access",
        provider_refresh_token: "session-refresh",
      },
    });

    const token = await getValidDiscordToken(client);

    expect(token).toBe("session-access");
    // 次回以降のために永続化する
    expect(rpc).toHaveBeenCalledWith(
      "upsert_discord_tokens",
      expect.objectContaining({
        p_access_token: "session-access",
        p_refresh_token: "session-refresh",
      })
    );
  });

  it("RPC が未適用（エラー）でもセッションにフォールバックする", async () => {
    const { client } = createMockSupabase({
      rpcError: { message: "function get_discord_tokens does not exist" },
      session: {
        provider_token: "session-access",
        provider_refresh_token: "session-refresh",
      },
    });

    const token = await getValidDiscordToken(client);

    expect(token).toBe("session-access");
  });

  it("永続化トークンもセッションも無ければ null を返す", async () => {
    const { client } = createMockSupabase({
      persistedRow: null,
      session: null,
    });

    const token = await getValidDiscordToken(client);

    expect(token).toBeNull();
  });

  it("DISCORD_CLIENT_SECRET 未設定時はリフレッシュせずフォールバックする", async () => {
    process.env.DISCORD_CLIENT_SECRET = "";
    const { client } = createMockSupabase({
      persistedRow: {
        access_token: "old-access",
        refresh_token: "old-refresh",
        expires_at: isoFromNow(-HOUR_MS),
      },
      session: null,
    });

    const token = await getValidDiscordToken(client);

    // リフレッシュ不可（secret 無し）かつフォールバック先も無いため null
    expect(token).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("storeDiscordTokens", () => {
  it("upsert_discord_tokens RPC を正しい引数で呼ぶ", async () => {
    const { client, rpc } = createMockSupabase({});

    await storeDiscordTokens(client, {
      accessToken: "a",
      refreshToken: "r",
      expiresInSeconds: 100,
    });

    expect(rpc).toHaveBeenCalledWith(
      "upsert_discord_tokens",
      expect.objectContaining({
        p_access_token: "a",
        p_refresh_token: "r",
        p_expires_at: expect.any(String),
      })
    );
  });

  it("RPC が無い（rpc 未定義）クライアントでも例外を投げない", async () => {
    const brokenClient = {} as never;

    await expect(
      storeDiscordTokens(brokenClient, { accessToken: "a", refreshToken: "r" })
    ).resolves.toBeUndefined();
  });
});

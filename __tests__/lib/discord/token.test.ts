/**
 * Discord トークン永続化・リフレッシュ（lib/discord/token.ts）のユニットテスト
 *
 * - 永続化済みトークンの利用
 * - 有効期限が近い場合の自動リフレッシュ
 * - リフレッシュ失敗時・未保存時のセッションフォールバック
 * - service-role クライアント未設定時の挙動
 * - DISCORD_CLIENT_SECRET 未設定時の挙動
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
}));

// service-role 管理クライアントのモック（from().select().eq().maybeSingle() / from().upsert()）
const mockMaybeSingle = vi.fn();
const mockUpsert = vi.fn(() => Promise.resolve({ error: null }));
const mockEq = vi.fn(() => ({ maybeSingle: mockMaybeSingle }));
const mockSelect = vi.fn(() => ({ eq: mockEq }));
const mockFrom = vi.fn(() => ({ select: mockSelect, upsert: mockUpsert }));
let mockAdminClient: { from: typeof mockFrom } | null = { from: mockFrom };
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => mockAdminClient,
}));

import { getValidDiscordToken, storeDiscordTokens } from "@/lib/discord/token";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const USER_ID = "user-1";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type TokenRow = {
  access_token: string;
  refresh_token: string;
  expires_at: string;
};

type SessionShape = {
  provider_token?: string | null;
  provider_refresh_token?: string | null;
} | null;

/** persisted トークン取得結果をセットする */
function setPersistedToken(row: TokenRow | null, error: unknown = null) {
  mockMaybeSingle.mockResolvedValue({ data: row, error });
}

/** auth.getSession のみを持つ mock Supabase クライアントを生成する */
function createMockSupabase(session: SessionShape) {
  const getSession = vi.fn(() => Promise.resolve({ data: { session } }));
  return { auth: { getSession } } as never;
}

function isoFromNow(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

describe("getValidDiscordToken", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdminClient = { from: mockFrom };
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
    setPersistedToken({
      access_token: "stored-access",
      refresh_token: "stored-refresh",
      expires_at: isoFromNow(DAY_MS),
    });
    const supabase = createMockSupabase(null);

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBe("stored-access");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockEq).toHaveBeenCalledWith("user_id", USER_ID);
  });

  it("有効期限が近い場合は refresh_token で再発行し保存する", async () => {
    setPersistedToken({
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: isoFromNow(-HOUR_MS), // 期限切れ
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
    const supabase = createMockSupabase(null);

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBe("new-access");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: USER_ID,
        access_token: "new-access",
        refresh_token: "new-refresh",
      }),
      expect.objectContaining({ onConflict: "user_id" })
    );
  });

  it("リフレッシュ失敗時はセッションの provider_token にフォールバックする", async () => {
    setPersistedToken({
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: isoFromNow(-HOUR_MS),
    });
    // Discord が refresh_token を拒否（失効）
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400 });
    const supabase = createMockSupabase({
      provider_token: "session-access",
      provider_refresh_token: "session-refresh",
    });

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBe("session-access");
  });

  it("永続化トークンが無ければセッションにフォールバックし、保存する", async () => {
    setPersistedToken(null);
    const supabase = createMockSupabase({
      provider_token: "session-access",
      provider_refresh_token: "session-refresh",
    });

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBe("session-access");
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: USER_ID,
        access_token: "session-access",
        refresh_token: "session-refresh",
      }),
      expect.objectContaining({ onConflict: "user_id" })
    );
  });

  it("service-role クライアント未設定でもセッションにフォールバックする", async () => {
    mockAdminClient = null;
    const supabase = createMockSupabase({
      provider_token: "session-access",
      provider_refresh_token: "session-refresh",
    });

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBe("session-access");
  });

  it("永続化トークンもセッションも無ければ null を返す", async () => {
    setPersistedToken(null);
    const supabase = createMockSupabase(null);

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBeNull();
  });

  it("DISCORD_CLIENT_SECRET 未設定時はリフレッシュせずフォールバックする", async () => {
    process.env.DISCORD_CLIENT_SECRET = "";
    setPersistedToken({
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: isoFromNow(-HOUR_MS),
    });
    const supabase = createMockSupabase(null);

    const token = await getValidDiscordToken(supabase, USER_ID);

    // リフレッシュ不可（secret 無し）かつフォールバック先も無いため null
    expect(token).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Discord のレスポンス形状が不正な場合はリフレッシュ失敗扱いにする", async () => {
    setPersistedToken({
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: isoFromNow(-HOUR_MS),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ access_token: "only-access" }), // 欠損
    });
    const supabase = createMockSupabase(null);

    const token = await getValidDiscordToken(supabase, USER_ID);

    expect(token).toBeNull();
  });
});

describe("storeDiscordTokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdminClient = { from: mockFrom };
  });

  it("user_discord_tokens に正しいペイロードで upsert する", async () => {
    await storeDiscordTokens(USER_ID, {
      accessToken: "a",
      refreshToken: "r",
      expiresInSeconds: 100,
    });

    expect(mockFrom).toHaveBeenCalledWith("user_discord_tokens");
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: USER_ID,
        access_token: "a",
        refresh_token: "r",
        expires_at: expect.any(String),
      }),
      expect.objectContaining({ onConflict: "user_id" })
    );
  });

  it("管理クライアントが無い場合は何もせず例外を投げない", async () => {
    mockAdminClient = null;

    await expect(
      storeDiscordTokens(USER_ID, { accessToken: "a", refreshToken: "r" })
    ).resolves.toBeUndefined();
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

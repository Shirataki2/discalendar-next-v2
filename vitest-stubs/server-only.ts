// vitest 用の `server-only` スタブ。
// 本物の `server-only` は React Server 環境以外で import されると例外を投げるため、
// jsdom/node で動く vitest では空モジュールにエイリアスして無効化する（test.alias）。
export {};

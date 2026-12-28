/**
 * Mutable runtime API configuration, kept separate from the persisted PluginSettings.
 * Holds the effective base URL after any 301/302 redirect probing and the derived WS URL.
 *
 * 运行时可变的 API 配置，与持久化的 PluginSettings 分离。
 * 保存经过 301/302 探测后的实际 base URL 及其对应的 WebSocket URL。
 */
export class RuntimeConfig {
  /** 当前运行时 HTTP API 地址 / Effective HTTP API base URL */
  runApi = "";
  /** 当前运行时 WebSocket API 地址 / Effective WebSocket API base URL */
  runWsApi = "";
  /** WebSocket 配置变更标志 / Flag indicating WS settings have changed */
  wsSettingChange = false;
  /**
   * 上次重载后实际生效的连接作用域（端点、令牌、库），用于判定账号 / 库 / 端点是否真的切换。
   * 不能每次从 settings 现读：reloadServices 被调用时 settings 已是新值，再与自身比较永远相等。
   * Last connection scope (endpoint, token, vault) actually in effect after the previous reload.
   * It must be remembered rather than re-read from settings: by the time reloadServices runs, settings already
   * hold the new values, so comparing settings against itself would never detect a switch.
   */
  connectionScope = "";

  /**
   * 原子更新两个 URL（去除尾部斜杠，同步推导 WS 地址）
   * Atomically update both URLs (strip trailing slash, derive WS URL).
   */
  update(api: string) {
    const clean = api ? api.replace(/\/+$/, "") : "";
    this.runApi = clean;
    this.runWsApi = clean ? clean.replace(/^http/, "ws") : "";
  }

  /**
   * 把一组（端点、令牌、库）规范化为可比较的作用域键。键只在内存中使用，不写日志、不落盘。
   * Normalize an (endpoint, token, vault) triple into a comparable scope key. In-memory only; never logged or persisted.
   */
  static scopeKey(api: string, token: string, vault: string): string {
    return JSON.stringify([api.replace(/\/+$/, ""), token, vault]);
  }
}

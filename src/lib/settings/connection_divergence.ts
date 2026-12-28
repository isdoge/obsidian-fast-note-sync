/**
 * 连接配置分叉检测（纯函数，无副作用，不写日志、不持久化）。
 * Connection-target divergence detection (pure, no side effects, no logging, no persistence).
 *
 * 背景：连接三元组（api / vault / token）同时存于 LocalStorage（缓存）与 data.json（持久兜底），
 * 读取优先级 LocalStorage > data.json。换库/改端点后若进程强退，可能出现 LocalStorage 已写新值、
 * data.json 仍是旧值（或反向：它机经配置同步写入新 data.json，而本机 LocalStorage 仍旧）。
 * 此时两侧指向不同同步目标，却会被静默拼成一组连接配置使用，造成错库写入。
 *
 * 这里只做「两侧是否指向不同目标」的判定：任一字段两侧均非空且不一致即视为分叉。
 * 单边为空（旧版配置尚未双写、或被清空）不视为分叉，维持既有「LocalStorage 优先、data.json 兜底」行为。
 *
 * token 以「已解码后的明文」传入比较：旧 token 可能仍然有效且指向另一账号，不能假设它会 401；
 * 明文只在本函数调用栈内比较，绝不写日志或落盘。调用方负责用既有解码路径（含旧格式兼容）解码。
 */

export interface ConnectionTriple {
  api: string;
  vault: string;
  token: string;
}

/**
 * 判定 LocalStorage 与 data.json 两侧的连接配置是否分叉（指向不同同步目标）。
 * Returns true when the two stores disagree on any field both sides define (non-empty).
 */
export function detectConnectionDivergence(ls: ConnectionTriple, data: ConnectionTriple): boolean {
  return (
    diverges(ls.api, data.api) ||
    diverges(ls.vault, data.vault) ||
    diverges(ls.token, data.token)
  );
}

/** 两侧均非空且不同即为分叉；任一侧为空（未配置/旧版单写）不算分叉。 */
function diverges(a: string, b: string): boolean {
  return !!a && !!b && a !== b;
}

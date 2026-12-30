// Budgets are in UTF-16 code units (String.length), not bytes or Unicode characters.
// The original LCS is never run above its old limits. Bound the DOM and the
// additional line indexes independently; a rejected input is still readable by page.
export const DIFF_LINES = 4000;
export const DIFF_CELLS = 1_000_000;
export const NOTE_LIMIT = 4 * 1024 * 1024;
export const EDIT_LIMIT = 32 * 1024;
const MAX_LINES = 100_000;
const LINE_LIMIT = 8192;
const SECTION_LIMIT = 16 * 1024;
const SECTION_LINES = 128;
const PREVIEW_SIZE = 8192;

export function needsSections(base: string, local: string, remote: string): boolean {
  if (base.length + local.length + remote.length > 512 * 1024) return true;
  const counts = [];
  for (const value of [base, local, remote]) {
    let start = 0, count = 1;
    const eols = /\r\n?|\n/g;
    let match: RegExpExecArray | null;
    while ((match = eols.exec(value))) {
      if (++count > DIFF_LINES || match.index - start > LINE_LIMIT) return true;
      start = eols.lastIndex;
    }
    if (value.length - start > LINE_LIMIT) return true;
    counts.push(count);
  }
  return counts[0] * Math.max(counts[1], counts[2]) > DIFF_CELLS || counts[1] * counts[2] > DIFF_CELLS;
}

// In Unicode mode the surrogate range matches lone halves only, not emoji.
export function invalidNoteText(value: string): boolean {
  return value.includes("\0") || value.includes("\ufffd") || /[\ud800-\udfff]/u.test(value);
}

export interface MergeSection {
  local: string;
  remote: string;
  localLine: number;
  remoteLine: number;
  merged: string;
  draft?: string;
}
export type SectionPlan = { sections: MergeSection[]; changes: number[] } | {
  reason: "size" | "line" | "ambiguous" | "binary";
};

/**
 * Only a complete, nonblank, byte-for-byte identical line unique on BOTH
 * sides can split a change. Reject crossed anchors instead of selecting one
 * plausible alignment. Between anchors a change is indivisible: never zip
 * unlike pages, not even after an apparently harmless insertion at the top.
 * Equal runs may be paged at any line. EOL belongs to the preceding line;
 * neither split nor join ever manufactures a separator or an empty last line.
 */
function* align(local: string, remote: string): Generator<void, SectionPlan> {
  if (Math.max(local.length, remote.length) > NOTE_LIMIT) return { reason: "size" };
  const lines: string[][] = [[], []];
  const indexes = [new Map<string, number>(), new Map<string, number>()];
  for (const [side, value] of [local, remote].entries()) {
    const rows = lines[side];
    const index = indexes[side];
    let start = 0, checkpoint = 0;
    for (let pos = 0; pos < value.length; pos++) {
      if (pos - start >= LINE_LIMIT && value[pos] !== "\n" && value[pos] !== "\r") return { reason: "line" };
      if (value[pos] === "\r" && value[pos + 1] === "\n") pos++;
      else if (value[pos] !== "\r" && value[pos] !== "\n" && pos + 1 !== value.length) continue;
      if (rows.length === MAX_LINES) return { reason: "size" };
      const line = value.slice(start, pos + 1);
      if (invalidNoteText(line)) return { reason: "binary" };
      if (line.trim()) index.set(line, index.has(line) ? -1 : rows.length);
      rows.push(line);
      start = pos + 1;
      if (start - checkpoint >= 65536 || rows.length % 512 === 0) {
        checkpoint = start;
        yield;
      }
    }
  }

  const [a, b] = lines;
  const sections: MergeSection[] = [];
  const changes: number[] = [];
  let left = 0, right = 0, equalLines = 0;
  function equal(line: string) {
    let last = sections[sections.length - 1];
    if (!equalLines || equalLines >= SECTION_LINES || last.local.length + line.length > SECTION_LIMIT) {
      last = { localLine: left + 1, remoteLine: right + 1, local: "", remote: "", merged: "" };
      sections.push(last);
      equalLines = 0;
    }
    last.local += line;
    last.remote = last.local;
    last.merged = last.local;
    left++;
    right++;
    equalLines++;
  }
  for (let i = 0; i <= a.length; i++) {
    if (i % 512 === 0) yield;
    const end = i === a.length;
    const j = end ? b.length : indexes[0].get(a[i]) === i ? indexes[1].get(a[i]) : undefined;
    if (j === undefined || j === -1) continue;
    if (j < right) return { reason: "ambiguous" };
    if (left !== i || right !== j) {
      // Large repeated stretches can be split only when the WHOLE gap is equal.
      let same = i - left === j - right;
      for (let k = 0; same && k < i - left; k++) {
        same = a[left + k] === b[right + k];
        if (k % 512 === 511) yield;
      }
      if (same) {
        while (left < i) {
          equal(a[left]);
          if (left % 512 === 0) yield;
        }
      } else {
        if ((end && !left && !right) || Math.max(i - left, j - right) > SECTION_LINES) return { reason: "ambiguous" };
        const l = a.slice(left, i).join("");
        const r = b.slice(right, j).join("");
        if (Math.max(l.length, r.length) > SECTION_LIMIT) return { reason: "ambiguous" };
        changes.push(sections.length);
        sections.push({ localLine: left + 1, remoteLine: right + 1, local: l, remote: r, merged: l });
        left = i;
        right = j;
        equalLines = 0;
      }
    }
    if (!end) equal(a[i]);
  }
  if (!sections.length) equal("");
  return { sections, changes };
}

/** Give the loading/cancel UI a turn before work, then yield between bounded slices. */
export async function planSections(local: string, remote: string, cancelled: () => boolean): Promise<SectionPlan | undefined> {
  const scan = align(local, remote);
  while (!cancelled()) {
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));
    if (cancelled()) return;
    const until = Date.now() + 6;
    for (let step = 0; step < 16; step++) {
      const result = scan.next();
      if (result.done) return result.value;
      if (Date.now() >= until) break;
    }
  }
}

/** Read-only paging only. Adjacent pages share exactly the same safe cut. */
export function readPage(text: string, page: number) {
  function cut(n: number) {
    const pos = Math.min(text.length, n * PREVIEW_SIZE);
    if (pos > 0 && pos < text.length && ((text[pos - 1] === "\r" && text[pos] === "\n") ||
        (text.charCodeAt(pos) & 0xfc00) === 0xdc00)) return pos + 1;
    return pos;
  }
  let total = Math.max(1, Math.ceil(text.length / PREVIEW_SIZE));
  if (total > 1 && cut(total - 1) === text.length) total--;
  return { total, text: text.slice(cut(page), cut(page + 1)) };
}

/** A textarea normalizes all EOLs to LF. Keep the exact original EOLs of
 * unchanged edges; map replacements in order, new lines in the local style. */
export function restoreBreaks(raw: string, edited: string): string {
  const old = raw.replace(/\r\n?/g, "\n");
  const next = edited.replace(/\r\n?/g, "\n");
  if (old === next) return raw;
  if (!raw.includes("\r")) return next;
  const breaks = raw.match(/\r\n?|\n/g) ?? [];
  let head = 0, tail = 0;
  const min = Math.min(old.length, next.length);
  while (head < min && old[head] === next[head]) head++;
  while (tail < min - head && old[old.length - tail - 1] === next[next.length - tail - 1]) tail++;
  const delta = breaks.length - (next.match(/\n/g)?.length ?? 0);
  const suffix = breaks.length - (old.slice(old.length - tail).match(/\n/g)?.length ?? 0);
  let index = 0, previousCR = -2;
  return next.replace(/\n/g, (_, offset: number) => {
    const i = index++;
    const eol = offset >= next.length - tail ? breaks[i + delta] : breaks[Math.min(i, Math.max(0, suffix - 1))];
    // Deleting text between a CR line and an LF line must not turn the two
    // breaks into one CRLF. Keep the second as a distinct logical newline.
    if (eol === "\n" && offset === previousCR + 1) return "\r\n";
    if (eol === "\r") previousCR = offset;
    return eol;
  });
}

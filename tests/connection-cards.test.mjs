import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Item 49: connection settings cards safe inline markup, keyboard activation,
// no double-open on embedded links, status announcements, while keeping the
// existing manual JSON paste fallback intact.
const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "views", "settings-view.tsx");
const source = fs.readFileSync(sourcePath, "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

const SAFE_LINK = "https://safe.example.com/docs";
const DEFAULT_SETUP_TABLE = [
  "",
  "| 方法 | 详情 |",
  "| --- | --- |",
  `| 私有搭建 | 访问 <a href='${SAFE_LINK}' target='_blank'>${SAFE_LINK}</a> 获取帮助 |`,
  "| 恶意描述 | 点击 <a href='javascript:alert(1)'>这里</a> 或 <img src=x onerror='alert(2)'> |",
].join("\n");

function loadSettingsViewModule(options = {}) {
  const {
    navigatorValue = {},
    isConnected = false,
    setupTable = DEFAULT_SETUP_TABLE,
  } = options;
  let stateValues = [];
  let hookIndex = 0;
  let refValues = [];
  let refIndex = 0;
  const openCalls = [];
  const statusListeners = [];

  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    console,
    window: {
      setTimeout: () => 1,
      clearTimeout() {},
      open(url, target, ...rest) {
        openCalls.push([url, target, ...rest]);
        return null;
      },
    },
    navigator: navigatorValue,
    activeDocument: { body: {} },
    require(id) {
      if (id === "react") {
        return {
          useState(initial) {
            const idx = hookIndex++;
            if (!(idx in stateValues)) {
              stateValues[idx] = typeof initial === "function" ? initial() : initial;
            }
            const setState = next => {
              stateValues[idx] = typeof next === "function" ? next(stateValues[idx]) : next;
            };
            return [stateValues[idx], setState];
          },
          useEffect() {},
          useRef(initial) {
            const idx = refIndex++;
            if (!(idx in refValues)) {
              refValues[idx] = { current: initial };
            }
            return refValues[idx];
          },
          useCallback: fn => fn,
        };
      }
      if (id === "react/jsx-runtime") {
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
          Fragment: Symbol("Fragment"),
        };
      }
      if (id === "react-dom") return { createPortal: node => node };
      if (id === "obsidian") return { setIcon() {} };
      if (id === "src/lib/utils/helpers_image") return { KofiImage: "", WXImage: "" };
      if (id === "src/lib/utils/helpers") return { dump() {} };
      if (id === "src/main") return {};
      if (id === "../lib/api/http_api_service") return {};
      if (id === "./note-history/lucide-icon") return { LucideIcon: () => null };
      if (id === "../lib/sync/conflict_store") return { resetConflictRecords: async () => {} };
      if (id === "../i18n/lang") {
        return {
          $: key => (key === "setting.remote.setup_table" ? setupTable : key),
          getLocale: () => "en",
        };
      }
      return {};
    },
  };
  vm.runInNewContext(code, context, { filename: sourcePath });
  return {
    exports: module.exports,
    context,
    openCalls,
    statusListeners,
    renderComponent(Component, props) {
      hookIndex = 0;
      refIndex = 0;
      return Component({ ...props, preparePaste: () => config => { props.plugin.staged = config; return true; } });
    },
  };
}

function findNodes(node, predicate, acc = []) {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  const children = node.props?.children;
  if (children !== undefined) findNodes(children, predicate, acc);
  return acc;
}

function textContent(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "object") return textContent(node.props?.children);
  return "";
}

function createPluginFixture({ connected = false } = {}) {
  return {
    settings: {
      api: "https://old.example.com",
      apiToken: "old-token",
      vault: "old-vault",
    },
    wsSettingChange: false,
    clipboardReadTip: "",
    localStorageManager: {
      clearSyncTime() {},
    },
    async saveAndReloadServices() {},
    settingTab: {
      refresh() {},
    },
    websocket: {
      isAuth: connected,
      isConnected: () => connected,
      addStatusListener() {},
      removeStatusListener() {},
    },
    api: {
      getUserInfo: async () => ({ username: "u", uid: 1 }),
      getSupportRecordsPage: async () => ({ list: [], pager: { page: 1, pageSize: 10, totalRows: 0 } }),
    },
  };
}

function getMethodCards(tree) {
  return findNodes(
    tree,
    n => n.type === "div" && typeof n.props?.className === "string" && n.props.className.includes("fns-method-card")
  );
}

function makeCardEvent(card, target) {
  return { target, currentTarget: card };
}

function makeKeyEvent(card, key, target = card) {
  let prevented = false;
  return {
    key,
    target,
    currentTarget: card,
    preventDefault() {
      prevented = true;
    },
    get prevented() {
      return prevented;
    },
  };
}

// 1. Pure renderer only allows http(s) links, bold and line breaks.
{
  const { exports: mod } = loadSettingsViewModule();
  assert.equal(typeof mod.renderSafeInlineMarkup, "function", "renderSafeInlineMarkup must be exported");
  assert.equal(typeof mod.extractMethodHref, "function", "extractMethodHref must be exported");
  assert.equal(typeof mod.getSafeHttpUrl, "function", "getSafeHttpUrl must be exported");

  const nodes = mod.renderSafeInlineMarkup(
    `A <b>bold</b> <a href="${SAFE_LINK}" target="_blank" onclick="evil()">site</a><br/>C`
  );
  const anchors = findNodes(nodes, n => n.type === "a");
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].props.href, SAFE_LINK);
  assert.equal(anchors[0].props.target, "_blank");
  assert.equal(anchors[0].props.rel, "noreferrer");
  assert.equal(typeof anchors[0].props.onClick, "function");
  assert.equal(anchors[0].props.children, "site");
  assert.equal("onclick" in anchors[0].props, false, "raw event attributes must not be forwarded");
  assert.equal("onmouseover" in anchors[0].props, false);
  assert.equal(findNodes(nodes, n => n.type === "strong").length, 1);
  assert.equal(findNodes(nodes, n => n.type === "strong")[0].props.children, "bold");
  assert.equal(findNodes(nodes, n => n.type === "br").length, 1);

  const blockedHrefs = [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(2)",
    " javascript:alert(3)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example.com/x",
    "/relative/path",
    "https:/single-slash",
  ];
  for (const href of blockedHrefs) {
    const out = mod.renderSafeInlineMarkup(`<a href="${href}">bad</a>`);
    assert.equal(findNodes(out, n => n.type === "a").length, 0, `must not render anchor for ${href}`);
    assert.equal(textContent(out), "bad");
    assert.equal(mod.getSafeHttpUrl(href), null, `must reject unsafe URL: ${href}`);
  }
  assert.equal(mod.getSafeHttpUrl("https://ok.example.com/a?b=1"), "https://ok.example.com/a?b=1");
  assert.equal(mod.getSafeHttpUrl("HTTP://ok.example.com"), "HTTP://ok.example.com");

  const mixed = mod.renderSafeInlineMarkup(
    `safe <a href="${SAFE_LINK}">ok</a> bad <a href="javascript:alert(1)">no</a>`
  );
  const mixedAnchors = findNodes(mixed, n => n.type === "a");
  assert.equal(mixedAnchors.length, 1);
  assert.equal(mixedAnchors[0].props.href, SAFE_LINK);

  const hostile = mod.renderSafeInlineMarkup(
    `<img src=x onerror=alert(1)><script>alert(1)</script><a href="${SAFE_LINK}"><img src=y></a>`
  );
  assert.equal(findNodes(hostile, n => n.type === "img").length, 0);
  assert.equal(findNodes(hostile, n => n.type === "script").length, 0);
  const hostileAnchor = findNodes(hostile, n => n.type === "a")[0];
  assert.equal(hostileAnchor.props.children, "<img src=y>", "nested markup in link label is rendered as plain text");

  assert.equal(mod.extractMethodHref("<a href='javascript:alert(1)'>click</a>"), null);
  assert.equal(mod.extractMethodHref("plain text href='https://not-a-tag.example'"), null);
  assert.equal(mod.extractMethodHref(`<a href="${SAFE_LINK}" rel="x">link</a>`), SAFE_LINK);
  const plain = mod.renderSafeInlineMarkup("plain text");
  assert.equal(plain.length, 1);
  assert.equal(textContent(plain), "plain text");
}

// 2. Cards expose button semantics, safe description markup and no dangerous HTML.
{
  const ui = loadSettingsViewModule();
  const plugin = createPluginFixture();
  const tree = ui.renderComponent(ui.exports.SettingsView, { plugin });
  const cards = getMethodCards(tree);
  assert.equal(cards.length, 2);

  assert.equal(cards[0].props.role, "button");
  assert.equal(cards[0].props.tabIndex, 0);
  assert.equal(cards[0].props["aria-label"], "私有搭建");
  assert.equal(cards[1].props.role, "button");
  assert.equal(cards[1].props.tabIndex, 0);
  assert.equal(cards[1].props["aria-label"], "恶意描述");
  assert.equal(
    findNodes(tree, n => n.props && Object.prototype.hasOwnProperty.call(n.props, "dangerouslySetInnerHTML")).length,
    0,
    "connection cards must not use dangerouslySetInnerHTML"
  );

  const safeAnchors = findNodes(cards[0], n => n.type === "a");
  assert.equal(safeAnchors.length, 1);
  assert.equal(safeAnchors[0].props.href, SAFE_LINK);
  assert.equal(safeAnchors[0].props.target, "_blank");
  assert.equal(safeAnchors[0].props.rel, "noreferrer");

  assert.equal(findNodes(cards[1], n => n.type === "a").length, 0, "javascript: link is not rendered as anchor");
  assert.equal(findNodes(cards[1], n => n.type === "img").length, 0, "img tag is not rendered as element");
  assert(textContent(cards[1]).includes("这里"));
  assert(textContent(cards[1]).includes("<img src=x onerror='alert(2)'>"));
}

// 3. Click and keyboard events: card opens safe link; inner link stops propagation and never double-opens.
{
  const ui = loadSettingsViewModule();
  const plugin = createPluginFixture();
  const tree = ui.renderComponent(ui.exports.SettingsView, { plugin });
  const cards = getMethodCards(tree);

  cards[0].props.onClick(makeCardEvent(cards[0], { closest: () => null }));
  assert.deepEqual(ui.openCalls, [[SAFE_LINK, "_blank"]]);

  ui.openCalls.length = 0;
  const anchor = findNodes(cards[0], n => n.type === "a")[0];
  let stopped = false;
  anchor.props.onClick({
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(stopped, true, "embedded link click stops propagation");
  assert.equal(ui.openCalls.length, 0, "embedded link click does not trigger window.open itself");

  // Even if an anchor click reaches the card handler, it must not open a second time.
  const anchorTarget = { closest: selector => (selector === "a" ? {} : null) };
  cards[0].props.onClick(makeCardEvent(cards[0], anchorTarget));
  assert.equal(ui.openCalls.length, 0, "card click ignores events originating inside an anchor");
  cards[0].props.onClick(makeCardEvent(cards[0], { tagName: "A" }));
  assert.equal(ui.openCalls.length, 0, "card click ignores anchor tag target");

  // Unsafe javascript: card cannot open anything on click or keyboard.
  cards[1].props.onClick(makeCardEvent(cards[1], { closest: () => null }));
  assert.equal(ui.openCalls.length, 0, "javascript: method card does not open");

  // Keyboard activation with Enter and Space on the card itself.
  const enterEvent = makeKeyEvent(cards[0], "Enter");
  cards[0].props.onKeyDown(enterEvent);
  assert.equal(enterEvent.prevented, true);
  assert.deepEqual(ui.openCalls, [[SAFE_LINK, "_blank"]]);

  ui.openCalls.length = 0;
  const spaceEvent = makeKeyEvent(cards[0], " ");
  cards[0].props.onKeyDown(spaceEvent);
  assert.equal(spaceEvent.prevented, true);
  assert.deepEqual(ui.openCalls, [[SAFE_LINK, "_blank"]]);

  ui.openCalls.length = 0;
  for (const key of ["Tab", "Escape", "a", "ArrowDown"]) {
    const otherEvent = makeKeyEvent(cards[0], key);
    cards[0].props.onKeyDown(otherEvent);
    assert.equal(otherEvent.prevented, false, `${key} must not be prevented`);
  }
  assert.equal(ui.openCalls.length, 0);

  // Key events from a focused inner link must not be handled as card activation.
  const innerKeyEvent = makeKeyEvent(cards[0], "Enter", anchor);
  cards[0].props.onKeyDown(innerKeyEvent);
  assert.equal(innerKeyEvent.prevented, false);
  assert.equal(ui.openCalls.length, 0);

  const maliciousKeyEvent = makeKeyEvent(cards[1], "Enter");
  cards[1].props.onKeyDown(maliciousKeyEvent);
  assert.equal(ui.openCalls.length, 0, "javascript: method card does not open by keyboard");
}

// 4. Status pill and paste toast announce changes through live regions.
{
  const ui = loadSettingsViewModule();
  const plugin = createPluginFixture({ connected: false });
  let tree = ui.renderComponent(ui.exports.SettingsView, { plugin });
  let pill = findNodes(
    tree,
    n => n.type === "div" && typeof n.props?.className === "string" && n.props.className.includes("fns-status-pill")
  )[0];
  assert.equal(pill.props.role, "status");
  assert.equal(pill.props["aria-live"], "polite");
  assert(pill.props.className.includes("is-disconnected"));
  assert(textContent(pill).includes("setting.remote.disconnected"));
  assert.equal(
    findNodes(tree, n => typeof n.props?.className === "string" && n.props.className.includes("fns-paste-toast")).length,
    0,
    "toast is hidden initially"
  );

  const connectedUi = loadSettingsViewModule();
  const connectedTree = connectedUi.renderComponent(connectedUi.exports.SettingsView, {
    plugin: createPluginFixture({ connected: true }),
  });
  const connectedPill = findNodes(
    connectedTree,
    n => n.type === "div" && typeof n.props?.className === "string" && n.props.className.includes("fns-status-pill")
  )[0];
  assert.equal(connectedPill.props.role, "status");
  assert.equal(connectedPill.props["aria-live"], "polite");
  assert(connectedPill.props.className.includes("is-connected"));
  assert(textContent(connectedPill).includes("setting.remote.connected"));

  // Clipboard unavailable still opens the manual paste fallback, and the error toast is announced.
  const pasteBtn = findNodes(tree, n => n.type === "button" && n.props?.className === "fns-premium-btn")[0];
  pasteBtn.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  tree = ui.renderComponent(ui.exports.SettingsView, { plugin });

  const errorToast = findNodes(
    tree,
    n => typeof n.props?.className === "string" && n.props.className.includes("fns-paste-toast")
  )[0];
  assert.equal(errorToast.props.role, "status");
  assert.equal(errorToast.props["aria-live"], "polite");
  assert(errorToast.props.className.includes("is-error"));
  assert.equal(textContent(errorToast), "setting.remote.clipboard_unavailable");

  const textarea = findNodes(tree, n => n.type === "input" && n.props.type === "password")[0];
  assert(textarea, "masked paste field remains available");
  textarea.props.onChange({
    target: { value: JSON.stringify({ api: "https://manual.example.com", apiToken: "tok", vault: "V" }) },
  });
  tree = ui.renderComponent(ui.exports.SettingsView, { plugin });
  const applyBtn = findNodes(tree, n => n.type === "button" && String(n.props?.className).includes("mod-cta"))[0];
  applyBtn.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  tree = ui.renderComponent(ui.exports.SettingsView, { plugin });

  const successToast = findNodes(
    tree,
    n => typeof n.props?.className === "string" && n.props.className.includes("fns-paste-toast")
  )[0];
  assert.equal(successToast.props.role, "status");
  assert.equal(successToast.props["aria-live"], "polite");
  assert(!successToast.props.className.includes("is-error"));
  assert.equal(textContent(successToast), "ui.connection_draft.pasted");
  assert.equal(findNodes(tree, n => n.type === "input" && n.props.type === "password").length, 0);
  assert.equal(plugin.settings.api, "https://old.example.com");
  assert.equal(plugin.staged.api, "https://manual.example.com");
  assert.equal(plugin.staged.apiToken, "tok");
  assert.equal(plugin.staged.vault, "V");
  assert.equal(ui.openCalls.length, 0, "paste flow never opens external links");
}

console.log("Connection cards: safe inline markup, protocol filtering, keyboard, link propagation and live status passed");

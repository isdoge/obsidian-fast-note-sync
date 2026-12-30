import { App, Modal, setIcon, TFile, Platform, Notice, normalizePath } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { hashContent, hashContentAsync, isPathExcluded, isPathInConfigSyncDirs } from "../lib/utils/helpers";
import { conflictBackupPaths, hasNoteResolution, readConflictMeta, removeConflictBackups, watchNoteResolution } from "../lib/sync/operator_note";
import { configModify } from "../lib/sync/operator_config";
import { acceptMissingNote, readonlyResolutionBlocked, resolveConflictEntry, resolvedSubmitBaseline } from "../lib/sync/conflict_resolve";
import { baselineFieldsFromDeleteRecord } from "../lib/storage/baseline_scope";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import { DIFF_CELLS, DIFF_LINES, EDIT_LIMIT, NOTE_LIMIT, invalidNoteText, needsSections, planSections, readPage, restoreBreaks } from "./long-note-merge";
import type { MergeSection, SectionPlan } from "./long-note-merge";

let conflictResolveModalSeq = 0;

/**
 * ConflictResolveModal provides a 3-column diff view for manual note conflict resolution.
 * ConflictResolveModal 提供三栏差异对比视图，供用户手动解决笔记同步冲突。
 *
 * Layout:
 *   [Left]  Local Diff  (Base -> Local,  read-only, line-numbered, color-highlighted)
 *   [Mid]   Remote Diff (Base -> Remote, read-only, line-numbered, color-highlighted)
 *   [Right] Merged Editor (editable textarea with Use-Local / Use-Remote shortcuts)
 *
 * 布局：
 *   [左栏] 本地差异（Base -> Local，只读，带行号与颜色高亮，类似笔记历史详情）
 *   [中栏] 云端差异（Base -> Remote，只读，带行号与颜色高亮）
 *   [右栏] 最终合并内容编辑器（可编辑 textarea，支持一键填入本地/云端内容）
 */
export class ConflictResolveModal extends Modal {
  private plugin: FastSync;
  private file: TFile;
  private localContent: string;
  private serverContent: string;
  private baseContent: string;
  private serverHash: string;
  /** 是否缺少共同祖先基线（区分“真实空 base”与“无基线”）/ Whether the common ancestor is missing */
  private baseMissing: boolean;
  /** 资源类型与完整路径（配置冲突时 file 对象不可用）/ Kind and full path (config conflicts have no TFile) */
  private kind: string;
  private targetPath: string;
  private serverRevision: string;
  private serverDeleted: boolean;
  private missingNoteHash?: string;
  private conflictReason: string;

  private editorEl: HTMLTextAreaElement;
  private editorSource: string;
  private editorContainerEl: HTMLElement;
  private resolved: boolean = false;
  private readonly mergeScope = SyncLogManager.getInstance().currentScope();
  private readonly epoch: number;
  private viewId = 0;
  private closed = false;
  private writtenNote?: string;
  private pendingAck?: ReturnType<typeof watchNoteResolution>;

  public static activePaths: Set<string> = new Set();

  constructor(
    app: App,
    plugin: FastSync,
    file: TFile,
    localContent: string,
    serverContent: string,
    baseContent: string,
    serverHash: string,
    baseMissing: boolean = false,
    options: { kind?: string; path?: string; serverRevision?: string; serverDeleted?: boolean; missingNoteHash?: string; conflictReason?: string } = {}
  ) {
    super(app);
    this.plugin = plugin;
    this.epoch = plugin.connectionTargetEpoch;
    this.file = file;
    this.localContent = localContent;
    this.editorSource = localContent;
    this.serverContent = serverContent;
    this.baseContent = baseContent;
    this.serverHash = serverHash;
    this.baseMissing = baseMissing;
    this.kind = options.kind || "note";
    this.targetPath = options.path || file.path;
    this.serverRevision = options.serverRevision || "";
    this.serverDeleted = options.serverDeleted === true;
    this.missingNoteHash = options.missingNoteHash;
    this.conflictReason = options.conflictReason || "";
  }

  private currentTarget(): boolean {
    return !this.closed && !this.plugin.unloaded && !this.plugin.connectionTargetBlocked &&
      this.plugin.connectionTargetEpoch === this.epoch && SyncLogManager.getInstance().currentScope() === this.mergeScope;
  }

  private async sameNoteVersion(): Promise<boolean> {
    const meta = await readConflictMeta(this.plugin, this.targetPath);
    if (!meta || (meta.kind && meta.kind !== "note") ||
        (meta.serverHash || meta.remoteHash || "") !== this.serverHash ||
        (meta.serverRevision || "") !== this.serverRevision || !!meta.serverDeleted !== this.serverDeleted ||
        (meta.baseMissing !== undefined && meta.baseMissing !== this.baseMissing)) return false;
    if (this.missingNoteHash !== undefined) {
      return meta.reason === "server_missing" && !!this.missingNoteHash && meta.localHashAtDetection === this.missingNoteHash;
    }
    return meta.reason !== "server_missing" && (this.serverDeleted ? !!this.serverRevision : !!(this.serverRevision || this.serverHash));
  }

  private canSubmitNote(): boolean {
    const { plugin: p, targetPath: path } = this;
    const ws = p.websocket;
    const caps = p.tokenCapabilities?.get();
    return this.currentTarget() && !readonlyResolutionBlocked(p) && p.settings.syncEnabled === true &&
      !!p.settings.api && !!p.settings.apiToken && !!p.settings.vault && !!ws?.ws && ws.isConnected() && ws.isOpen && ws.isAuth && ws.isRegister && !ws.userDisabledSync &&
      p.isSyncBaselineModeEnabled?.() === true && caps?.readOnly === false && caps.permissions?.noteWrite === true &&
      Array.isArray(caps.vaults) && (!caps.vaults.length || caps.vaults.includes(p.settings.vault)) &&
      !p.mirrorSession && !p.mirrorPreviewing && !p.syncSafety?.isRetryHeld() && !p.trafficPolicy?.shouldPauseSync() &&
      p.syncState.conflictedPaths.has(path) && !p.pendingNoteDeleteAcks.has(path) && !p.pendingDeleteNotePaths.has(path) &&
      !p.retryQueue?.ownsPendingPath(path) && !!p.fileHashManager?.isReady() && !p.fileHashManager.repairActive &&
      !p.fileHashManager.awaitingRepair(path) && !p.fileHashManager.requiresVerification(path) &&
      path.endsWith(".md") && !isPathExcluded(path, p) && !isPathInConfigSyncDirs(path, p);
  }

  /** Both editors submit the exact reviewed string. Acquire the slot before
   * touching disk; failure or cancellation must leave the conflict frozen. */
  private async submitResolvedNote(finalContent: string): Promise<boolean> {
    const { plugin, targetPath: path, file } = this;
    const { vault } = this.app;
    const view = this.viewId;
    const ws = plugin.websocket;
    const socket = ws?.ws;
    const connection = ws?.unregisterGenerationValue;
    const current = () => view === this.viewId && plugin.websocket === ws && ws?.ws === socket &&
      ws?.unregisterGenerationValue === connection && this.canSubmitNote() &&
      file.path === path && vault.getFileByPath(path) === file && this.app.vault === vault;
    const ready = () => current() && !plugin.isSyncing && !plugin.isSyncRequesting && !plugin.syncState.activeSyncContext;
    if (!ready() || hasNoteResolution(plugin, path) || invalidNoteText(finalContent)) return false;
    const logs = SyncLogManager.getInstance();
    const originalConflict = logs.latestForPath(path);
    if (!this.serverDeleted && this.serverHash && await hashContentAsync(this.serverContent) !== this.serverHash) return false;
    const contentHash = await hashContentAsync(finalContent);
    if (!ready()) return false;
    const limiter = plugin.concurrencyLimiter;
    const slot = await limiter.waitForSlotWithLease(path);
    if (!slot.granted || (plugin.settings.concurrencyControlEnabled && !slot.lease)) return false;
    try {
      const pending = await plugin.lockManager.withLock(path, async () => {
        if (!ready() || hasNoteResolution(plugin, path)) return false;
        // Compare the exact note the user reviewed, not its mtime or a cached hash.
        // On retry after a failed send, only our own preceding write can replace it.
        const expected = this.writtenNote ?? this.localContent;
        if (!await this.sameNoteVersion() || await vault.read(file) !== expected || !ready()) return false;
        if (expected !== finalContent) {
          if (this.writtenNote === undefined) {
            const { localBackupPath } = conflictBackupPaths(plugin, path);
            const adapter = vault.adapter;
            let backup = localBackupPath;
            if (await adapter.exists(backup) && await adapter.read(backup) !== expected) {
              // Never replace an earlier recovery copy.
              backup += "." + Date.now() + ".md";
            }
            if (!await adapter.exists(backup)) {
              if (!ready()) return false;
              await adapter.write(backup, expected);
            }
            if (await adapter.read(backup) !== expected) return false;
          }
          if (!await this.sameNoteVersion() || !ready()) return false;
          await vault.process(file, value => {
            if (!ready() || value !== expected) throw Error("Note changed before merge");
            return finalContent;
          });
          this.writtenNote = finalContent;
        }
        if (!ready() || !await this.sameNoteVersion() || await vault.read(file) !== finalContent || !ready()) return false;
        const baseline = resolvedSubmitBaseline({ serverHash: this.serverHash, serverRevision: this.serverRevision, serverDeleted: this.serverDeleted });
        const data = {
          vault: plugin.settings.vault, path, pathHash: hashContent(path),
          ...baselineFieldsFromDeleteRecord(baseline),
          ...(this.serverRevision ? { baseRevision: this.serverRevision } : {}),
          content: finalContent, contentHash, ctime: file.stat.ctime, mtime: file.stat.mtime, isConflictResolved: true,
        };
        const adoptedRemote = this.missingNoteHash === undefined && !this.serverDeleted &&
          this.serverHash === contentHash && this.serverContent === finalContent;
        const ack = watchNoteResolution(plugin, path, contentHash, this.serverRevision, adoptedRemote,
          () => current() && file.stat.mtime === data.mtime);
        this.pendingAck = ack;
        const sent = await ws.SendMessage("NoteModify", data, () => !ready() || !ack.current(), ack.sent, ack.context);
        return sent ? ack : false;
      });
      // Do not hold the path lock while awaiting the ACK. Only a matching ACK can
      // retire this freeze; check the reviewed file and metadata once more.
      if (!pending || !await pending.result || !current()) return false;
      const cleaned = await plugin.lockManager.withLock(path, async () => {
        if (!current() || await vault.read(file) !== finalContent || !await this.sameNoteVersion() ||
            !current() || hasNoteResolution(plugin, path)) return false;
        // An intervening conflict can have the same remote revision. Never unfreeze
        // a replacement record, or turn a different attempt into a resolved one.
        const latest = logs.latestForPath(path);
        if (latest && latest.id !== originalConflict?.id) return false;
        plugin.menuManager.removeConflictedPath(path);
        const evidence = latest?.action === "NoteManualMergeConflict" ? this.serverHash : this.serverRevision;
        if (latest?.conflictKind === "note" && evidence && latest.revision === evidence) logs.resolveConflict(latest);
        await removeConflictBackups(plugin, path, { keepLocalBackup: true });
        return true;
      });
      return cleaned === true;
    } finally {
      this.pendingAck?.cancel();
      this.pendingAck = undefined;
      limiter.releaseSlotIfOwned(slot.lease);
    }
  }

  /**
   * 应用文本配置的合并结果：虚拟配置必须写回 localStorage，否则随后 receiveConfigModifyAck
   * 读到的本地哈希仍是被合并前的旧值，会被当成“上传途中又编辑”并触发一次回环重传。
   * 走 handleReceivedUpdate 同时记录哈希与时间戳，不产生回环。磁盘配置仍写文件。
   * Apply a merged text setting: virtual configs must be written back into localStorage, otherwise
   * the following receiveConfigModifyAck reads the pre-merge value, treats it as an edit made
   * during upload and schedules a loop resend. handleReceivedUpdate records the hash/mtime and
   * breaks the loop. Disk configs are still written to their file.
   */
  private async applySettingResolution(finalContent: string): Promise<void> {
    const isVirtual = this.plugin.localStorageManager.isVirtualPath(this.targetPath);
    if (isVirtual) {
      if (!await this.plugin.localStorageManager.handleReceivedUpdate(this.targetPath, finalContent)) {
        throw new Error('Unsupported virtual setting');
      }
    } else {
      await this.app.vault.adapter.write(normalizePath(this.targetPath), finalContent);
    }
    this.plugin.menuManager.removeConflictedPath(this.targetPath);
    // 先受控提交，提交成功后才清理冲突备份：清理在前会让提交失败时既丢了远端版本，
    // 又失去了冲突标记（无法再次打开解决窗口）
    // Submit first, clean up backups only after it succeeds: cleaning first loses both the
    // stashed remote version and the conflict marker when the submit fails
    await this.plugin.lockManager.withLock(this.targetPath, async () => {
      // 提交以用户在本窗口核对过的远端版本为准，内容基线同样取这一刻的远端哈希；
      // 远端已删时不带内容哈希，只凭精确的墓碑版本号完成条件校验。与笔记、附件的冲突解决一致。
      // The submit is anchored to the remote version verified in this window, and so is the content
      // baseline; with a deleted remote no content hash is carried and the exact tombstone revision
      // alone performs the conditional check. Consistent with note and attachment resolution.
      await configModify(this.targetPath, this.plugin, false, isVirtual ? finalContent : undefined, true,
        {
          isConflictResolved: true, baseRevision: this.serverRevision,
          baseline: resolvedSubmitBaseline({ serverHash: this.serverHash, serverRevision: this.serverRevision, serverDeleted: this.serverDeleted }),
        });
    }, { maxRetries: 2, retryInterval: 50 });
    try {
      await removeConflictBackups(this.plugin, this.targetPath);
    } catch (e) {
      console.error("Failed to clean up conflict-notes files on resolve:", e);
    }
  }

  // 无基线配置：采用远端是本地动作，不发 SettingModify；暂留则保持冲突冻结。
  private async acceptRemoteSetting() {
    if (this.resolved || !this.currentTarget()) return;
    this.resolved = true;
    try {
      const result = await this.plugin.lockManager.withLock(this.targetPath,
        () => resolveConflictEntry(this.plugin, this.targetPath, "remote"));
      if (result?.ok) {
        this.plugin.statusBarManager.updateConflictBadge();
        new Notice($("ui.conflict.setting_remote_applied"));
        this.close();
      } else {
        new Notice(result?.reason === "new_edit" ? $("ui.conflict.setting_changed")
          : $("ui.conflict.action_failed"));
      }
    } catch {
      new Notice($("ui.conflict.action_failed"));
    } finally {
      this.resolved = false;
    }
  }

  // 远端没有正文，二次确认只影响本地，绝不走合并上传。
  private async confirmMissingNote(expectedHash: string) {
    const { ConfirmModal } = await import("./confirm-modal");
    const apply = async () => {
      if (this.resolved || !this.currentTarget()) return;
      this.resolved = true;
      try {
        const result = await acceptMissingNote(this.plugin, this.targetPath, expectedHash);
        if (result.ok) {
          this.close();
          return;
        }
        new Notice(result.reason === "new_edit"
          ? $("ui.conflict.batch_skipped_new_edit", { count: "1", paths: this.targetPath })
          : $("ui.conflict.action_failed"));
      } catch {
        new Notice($("ui.conflict.action_failed"));
      } finally {
        this.resolved = false;
      }
    };
    new ConfirmModal(this.app, $("ui.conflict.reason_server_missing"), this.targetPath,
      () => { void apply(); }, $("ui.conflict.accept_missing_note")).open();
  }

  onOpen() {
    this.closed = false;
    this.viewId++;
    ConflictResolveModal.activePaths.add(this.targetPath);
    this.containerEl.addClass("note-history-modal");
    this.modalEl.addClass("conflict-resolve-modal");
    if (Platform.isMobile) {
      this.modalEl.addClass("is-mobile");
    }

    const { contentEl, titleEl } = this;

    titleEl.createSpan({ text: $("ui.conflict.modal_title") || "冲突解决" });
    titleEl.createDiv({ cls: "title-path", text: ` - ${this.targetPath}` });

    const container = contentEl.createDiv({ cls: "conflict-resolve-container" });

    const isNote = this.kind === "note";
    if ((isNote && needsSections(this.baseContent, this.localContent, this.serverContent)) ||
        (!isNote && this.kind !== "setting") || invalidNoteText(this.localContent) ||
        invalidNoteText(this.serverContent) || invalidNoteText(this.baseContent)) {
      void this.openSections(container);
      return;
    }

    // Render description bar // 渲染描述文案栏
    // 缺少共同祖先时不能用“对比 Base”的措辞，否则用户会误以为空文本就是真实祖先
    // Without an ancestor the diff-vs-base wording is misleading: empty text is not a real base
    container.createDiv({
      cls: this.baseMissing ? "conflict-resolve-desc conflict-resolve-desc-base-missing" : "conflict-resolve-desc",
      text: this.missingNoteHash !== undefined ? $("ui.conflict.reason_server_missing") : this.kind === "setting" && this.conflictReason === "no_baseline"
        ? (this.serverDeleted ? $("ui.conflict.modal_desc_setting_no_base_server_missing") : $("ui.conflict.modal_desc_setting_no_base"))
        : this.baseMissing
        ? ($("ui.conflict.modal_desc_no_base") || "本地笔记与远端同名笔记内容不同，但两端没有可用的共同基线（可能是首次接入或本地同步状态丢失）。两侧内容均未被改动，请在最右侧编辑最终内容后提交；差异仅作对照，不代表本地或远端是对方的修改。")
        : ($("ui.conflict.modal_desc") || "本地版本和远端版本为只读对照，请在最右侧的「冲突解决版本」中编辑出最终内容，然后点击下方「解决冲突」进行保存和提交。")
    });
    if (this.baseMissing && this.missingNoteHash === undefined) {
      container.createDiv({
        cls: "conflict-resolve-base-missing-badge",
        text: $("ui.conflict.base_missing_badge") || "缺少共同基线 · 两侧均保留",
      });
    }

    const diffWrap = container.createDiv({ cls: "conflict-resolve-diff-wrap" });

    const localDiffLines = computeDiffLines(this.baseContent || "", this.localContent);
    const remoteDiffLines = computeDiffLines(this.baseContent || "", this.serverContent);

    const localScrollEl = this.createDiffColumn(
      diffWrap,
      ($("ui.conflict.local_title") || "本地版本"),
      localDiffLines,
      ($("ui.conflict.use_local") || "使用本地->"),
      () => {
        if (this.editorEl) {
          this.editorEl.value = this.editorSource = this.localContent;
          this.editorEl.dispatchEvent(new Event("input"));
          this.triggerFlashEffect();
        }
      }
    );

    const remoteScrollEl = this.createDiffColumn(
      diffWrap,
      ($("ui.conflict.server_title") || "远端版本"),
      remoteDiffLines,
      this.missingNoteHash !== undefined ? $("ui.conflict.accept_missing_note") : this.kind === "setting" && this.conflictReason === "no_baseline" && !this.serverDeleted
        ? $("ui.conflict.setting_accept_remote") : ($("ui.conflict.use_remote") || "使用远端->"),
      () => {
        if (this.missingNoteHash !== undefined) {
          void this.confirmMissingNote(this.missingNoteHash);
          return;
        }
        if (this.kind === "setting" && this.conflictReason === "no_baseline" && !this.serverDeleted) {
          void this.acceptRemoteSetting();
          return;
        }
        if (this.editorEl) {
          this.editorEl.value = this.editorSource = this.serverContent;
          this.editorEl.dispatchEvent(new Event("input"));
          this.triggerFlashEffect();
        }
      }
    );
    // 配置 no_baseline 且 serverDeleted：这是旧服务端对无基线配置的查询回包（可能是"不存在"，
    // 也可能是查库失败），不是可信的远端删除。隐藏"使用远端"按钮，避免把空远端一键套用成本地删除；
    // 用户仍可在编辑器里自行编辑，或选择"保留本地"完成上传。
    // Setting no_baseline + serverDeleted: a legacy server's reply to a baseline-less probe, which
    // may mean "absent" or "DB lookup failed" — not a trusted remote delete. Hide the "use remote"
    // button so an empty remote cannot be applied as a local delete in one click; the user can still
    // edit freely or choose "keep local" to upload.
    if (this.kind === "setting" && this.conflictReason === "no_baseline" && this.serverDeleted) {
      remoteScrollEl.querySelectorAll(".col-btn-group button").forEach((b) => {
        if ((b.textContent || "") === ($("ui.conflict.use_remote") || "使用远端->")) b.remove();
      });
    }

    const { textarea, lineNumbers, updateLineNumbers } = this.createEditorColumn(diffWrap);
    this.editorEl = textarea;

    let alignActiveHunk: (() => void) | undefined;
    const { tabBar } = this.createTabs(container, diffWrap, () => {
      if (alignActiveHunk) window.requestAnimationFrame(alignActiveHunk);
    });
    // The mobile editor has zero-height rows until its panel becomes visible.
    updateLineNumbers();

    // 差异块定位与上下跳转：打开弹窗后自动滚动到第一个差异行，长笔记无需手工翻找
    // Diff hunk navigation: auto-scroll to the first diff line on open and allow prev/next jumps
    const diffHunks = collectDiffHunkAnchors(localDiffLines, remoteDiffLines);
    if (diffHunks.length > 0) {
      let currentHunkIdx = 0;
      const navBar = container.createDiv({ cls: "conflict-diff-nav" });
      container.insertBefore(navBar, tabBar);

      const prevBtn = navBar.createEl("button", {
        text: $("ui.conflict.prev_diff") || "上一处差异",
        cls: "conflict-diff-nav-btn",
      });
      const counterEl = navBar.createSpan({ cls: "conflict-diff-nav-counter" });
      const nextBtn = navBar.createEl("button", {
        text: $("ui.conflict.next_diff") || "下一处差异",
        cls: "conflict-diff-nav-btn",
      });

      const scrollColumnToLine = (scrollEl: HTMLDivElement, lineIndex: number) => {
        if (!scrollEl.clientHeight || lineIndex < 0 || lineIndex >= scrollEl.children.length) return;
        const child = scrollEl.children[lineIndex] as HTMLElement;
        if (!child) return;
        scrollEl.scrollTop = Math.max(0, child.offsetTop - 48);
      };

      const jumpToHunk = (idx: number) => {
        if (diffHunks.length === 0) return;
        currentHunkIdx = ((idx % diffHunks.length) + diffHunks.length) % diffHunks.length;
        const anchor = diffHunks[currentHunkIdx];
        counterEl.setText($("ui.conflict.diff_position", {
          current: String(currentHunkIdx + 1),
          total: String(diffHunks.length),
        }) || `${currentHunkIdx + 1} / ${diffHunks.length}`);

        activeSource = null;
        if (anchor.localIndex >= 0) scrollColumnToLine(localScrollEl, anchor.localIndex);
        if (anchor.remoteIndex >= 0) scrollColumnToLine(remoteScrollEl, anchor.remoteIndex);
        if (textarea.clientHeight && anchor.editorLineNumber !== undefined && anchor.editorLineNumber >= 1) {
          const editorChild = lineNumbers.children[anchor.editorLineNumber - 1] as HTMLElement | undefined;
          if (editorChild) {
            textarea.scrollTop = Math.max(0, editorChild.offsetTop - 48);
            lineNumbers.scrollTop = textarea.scrollTop;
          }
        }
      };

      prevBtn.onClickEvent(() => jumpToHunk(currentHunkIdx - 1));
      nextBtn.onClickEvent(() => jumpToHunk(currentHunkIdx + 1));

      // 隐藏列没有可测行高。等切换后的布局生效，再将新列定位到当前差异。
      alignActiveHunk = () => jumpToHunk(currentHunkIdx);
      window.requestAnimationFrame(alignActiveHunk);
    }

    const scrollContainers = [localScrollEl, remoteScrollEl, textarea];
    let activeSource: HTMLElement | null = null;
    const singleColumn = () => tabBar.clientHeight > 0;

    // Helper to force sync all scroll containers to top or bottom edges
    // 边缘同步的快速处理辅助函数，用来解决首尾有大段差异行时，单纯依靠行映射查找无法滚到顶部/底部死角的问题
    const syncAllToEdge = (source: HTMLElement, position: "top" | "bottom") => {
      scrollContainers.forEach(targetEl => {
        if (targetEl !== source) {
          targetEl.scrollTop = position === "top" ? 0 : (targetEl.scrollHeight - targetEl.clientHeight);
        }
      });
    };

    // Use mouseenter and touchstart to lock activeScrollSource instantly on user interaction
    // 使用 mouseenter 和 touchstart 在用户交互时瞬间锁定当前栏为主滚动源，彻底避免高频滚动下的异步回弹与卡顿死锁
    scrollContainers.forEach(container => {
      const lockSource = () => {
        activeSource = container;
      };
      container.addEventListener("mouseenter", lockSource);
      container.addEventListener("touchstart", lockSource, { passive: true });
    });

    // Helper to find index of the first line inside the viewport of a scroll container
    // 获取当前处于滚动容器可视区顶部的行索引的辅助函数
    const getVisibleLineIndex = (container: HTMLDivElement): number => {
      const children = container.children;
      const scrollTop = container.scrollTop;
      for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx] as HTMLElement;
        if (child.offsetTop + child.offsetHeight > scrollTop) {
          return idx;
        }
      }
      return 0;
    };

    // Helper to find the index of the first line inside the viewport of the editable textarea based on measured lineNumbers
    // 基于已测量行高列表计算当前编辑器可视区顶部的行索引的辅助函数，确保折行长文本能精确定位
    const getEditorVisibleLineIndex = (): number => {
      const children = lineNumbers.children;
      const scrollTop = textarea.scrollTop;
      for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx] as HTMLElement;
        if (child.offsetTop + child.offsetHeight > scrollTop) {
          return idx;
        }
      }
      return 0;
    };

    // 1. Scroll Left Column // 滚动左栏
    localScrollEl.addEventListener("scroll", () => {
      if (singleColumn()) return;
      if (activeSource && activeSource !== localScrollEl) return;
      if (!activeSource) activeSource = localScrollEl;

      // Top/Bottom Edge Alignment // 首尾边缘拦截对齐
      if (localScrollEl.scrollTop <= 5) {
        syncAllToEdge(localScrollEl, "top");
        return;
      }
      if (localScrollEl.scrollTop >= localScrollEl.scrollHeight - localScrollEl.clientHeight - 5) {
        syncAllToEdge(localScrollEl, "bottom");
        return;
      }

      const idx = getVisibleLineIndex(localScrollEl);
      const localLine = localDiffLines[idx];
      if (localLine) {
        // Sync Middle Column via Base Line Number // 通过 Base 行号同步中栏
        if (localLine.baseLineNumber !== undefined) {
          const remoteIdx = remoteDiffLines.findIndex(l => l.baseLineNumber === localLine.baseLineNumber);
          if (remoteIdx !== -1) {
            const targetChild = remoteScrollEl.children[remoteIdx] as HTMLElement;
            if (targetChild) remoteScrollEl.scrollTop = targetChild.offsetTop;
          }
        }

        // Sync Right Column via New Line Number (LineNumber) // 通过新行号同步右栏
        let targetLineNum = localLine.lineNumber;
        if (targetLineNum === undefined) {
          // If deleted line, find nearest preceding line with a line number // 若是删除行，往前找最近的有行号的行
          for (let k = idx - 1; k >= 0; k--) {
            if (localDiffLines[k].lineNumber !== undefined) {
              targetLineNum = localDiffLines[k].lineNumber;
              break;
            }
          }
        }
        if (targetLineNum !== undefined) {
          const targetChild = lineNumbers.children[targetLineNum - 1] as HTMLElement;
          if (targetChild) {
            textarea.scrollTop = targetChild.offsetTop;
          }
        }
      }
    });

    // 2. Scroll Middle Column // 滚动中栏
    remoteScrollEl.addEventListener("scroll", () => {
      if (singleColumn()) return;
      if (activeSource && activeSource !== remoteScrollEl) return;
      if (!activeSource) activeSource = remoteScrollEl;

      // Top/Bottom Edge Alignment // 首尾边缘拦截对齐
      if (remoteScrollEl.scrollTop <= 5) {
        syncAllToEdge(remoteScrollEl, "top");
        return;
      }
      if (remoteScrollEl.scrollTop >= remoteScrollEl.scrollHeight - remoteScrollEl.clientHeight - 5) {
        syncAllToEdge(remoteScrollEl, "bottom");
        return;
      }

      const idx = getVisibleLineIndex(remoteScrollEl);
      const remoteLine = remoteDiffLines[idx];
      if (remoteLine) {
        // Sync Left Column via Base Line Number // 通过 Base 行号同步左栏
        let localIdx = -1;
        if (remoteLine.baseLineNumber !== undefined) {
          localIdx = localDiffLines.findIndex(l => l.baseLineNumber === remoteLine.baseLineNumber);
          if (localIdx !== -1) {
            const targetChild = localScrollEl.children[localIdx] as HTMLElement;
            if (targetChild) localScrollEl.scrollTop = targetChild.offsetTop;
          }
        }

        // Sync Right Column via Left Column's Line Number // 通过左栏桥接行号同步右栏
        if (localIdx !== -1) {
          let targetLineNum = localDiffLines[localIdx].lineNumber;
          if (targetLineNum === undefined) {
            for (let k = localIdx - 1; k >= 0; k--) {
              if (localDiffLines[k].lineNumber !== undefined) {
                targetLineNum = localDiffLines[k].lineNumber;
                break;
              }
            }
          }
          if (targetLineNum !== undefined) {
            const targetChild = lineNumbers.children[targetLineNum - 1] as HTMLElement;
            if (targetChild) {
              textarea.scrollTop = targetChild.offsetTop;
            }
          }
        }
      }
    });

    // 3. Scroll Right Column (Textarea) // 滚动右栏 (编辑器)
    textarea.addEventListener("scroll", () => {
      // Sync its own line numbers column // 同步滚动右栏自己左侧的行号条
      lineNumbers.scrollTop = textarea.scrollTop;

      if (singleColumn()) return;
      if (activeSource && activeSource !== textarea) return;
      if (!activeSource) activeSource = textarea;

      // Top/Bottom Edge Alignment // 首尾边缘拦截对齐
      if (textarea.scrollTop <= 5) {
        syncAllToEdge(textarea, "top");
        return;
      }
      if (textarea.scrollTop >= textarea.scrollHeight - textarea.clientHeight - 5) {
        syncAllToEdge(textarea, "bottom");
        return;
      }

      const rightLineNum = getEditorVisibleLineIndex() + 1;

      // Sync Left Column via Line Number // 通过行号寻找左栏对应行并同步
      const localIdx = localDiffLines.findIndex(l => l.lineNumber === rightLineNum);
      if (localIdx !== -1) {
        const targetChild = localScrollEl.children[localIdx] as HTMLElement;
        if (targetChild) localScrollEl.scrollTop = targetChild.offsetTop;

        // Sync Middle Column via Left Column's Base Line Number // 通过左栏 Base 行号同步中栏
        const baseLineNum = localDiffLines[localIdx].baseLineNumber;
        if (baseLineNum !== undefined) {
          const remoteIdx = remoteDiffLines.findIndex(l => l.baseLineNumber === baseLineNum);
          if (remoteIdx !== -1) {
            const targetChildRemote = remoteScrollEl.children[remoteIdx] as HTMLElement;
            if (targetChildRemote) remoteScrollEl.scrollTop = targetChildRemote.offsetTop;
          }
        }
      }
    });

    this.createActions(container, () => this.kind === "note" ? restoreBreaks(this.editorSource, textarea.value) : textarea.value);
  }

  private async openSections(container: HTMLElement) {
    const view = this.viewId;
    container.addClass("fns-long-merge");
    const status = container.createDiv({ cls: "conflict-resolve-desc", attr: { role: "status" } });
    status.setText($("ui.long_merge.loading"));
    const cancel = container.createEl("button", { text: $("ui.button.cancel") });
    cancel.onClickEvent(() => this.close());
    const cancelled = () => this.closed || view !== this.viewId;
    const absent = this.missingNoteHash !== undefined || this.serverDeleted;
    const plan = this.kind === "note" && (this.baseContent.length > NOTE_LIMIT || !invalidNoteText(this.baseContent))
      ? await planSections(this.localContent, absent ? "" : this.serverContent, cancelled)
      : { reason: "binary" as const };
    if (!plan || cancelled()) return;
    if (!this.currentTarget()) {
      status.setText($("ui.long_merge.stale"));
      return;
    }
    if (this.baseMissing && this.missingNoteHash === undefined) {
      container.createDiv({ cls: "conflict-resolve-base-missing-badge", text: $("ui.conflict.base_missing_badge") });
    }
    if ("reason" in plan && plan.reason === "binary") {
      status.setText($("ui.long_merge.binary"));
      return;
    }
    if (absent || "reason" in plan) {
      // Never display a tombstone / an unavailable body as selectable empty text.
      const pages = container.createDiv({ cls: "fns-long-pages" });
      this.createReader(pages, $("ui.conflict.local_title"), this.localContent);
      if (absent) {
        status.setText((this.serverDeleted ? $("ui.conflict.reason_remote_deleted") : $("ui.conflict.reason_server_missing")) +
          " · " + $("ui.long_merge.keep_local"));
        cancel.remove();
        if (this.missingNoteHash !== undefined) {
          const hash = this.missingNoteHash;
          container.createEl("button", { text: $("ui.conflict.accept_missing_note") })
            .onClickEvent(() => { if (this.currentTarget() && !this.resolved) void this.confirmMissingNote(hash); });
        }
        this.createActions(container, () => this.localContent);
      } else if ("reason" in plan) {
        status.setText(plan.reason === "line" ? $("ui.long_merge.line") : plan.reason === "size"
          ? $("ui.long_merge.size") : $("ui.long_merge.ambiguous"));
        this.createReader(pages, $("ui.conflict.server_title"), this.serverContent);
      }
      return;
    }
    cancel.remove();
    status.setText($("ui.long_merge.help"));
    this.createSectionEditor(container, plan, status);
  }

  /** Read-only pages are display cuts, never inputs to the merge model. */
  private createReader(container: HTMLElement, title: string, text: string) {
    const col = container.createDiv({ cls: "fns-long-reader" });
    const nav = col.createDiv({ cls: "conflict-diff-nav" });
    nav.createEl("strong", { text: title });
    const prev = nav.createEl("button", { text: $("ui.long_merge.prev_page") });
    const counter = nav.createSpan({ attr: { role: "status" } });
    const next = nav.createEl("button", { text: $("ui.long_merge.next_page") });
    const content = col.createEl("pre", { cls: "fns-long-text", attr: { tabindex: "0", "aria-label": title } });
    let index = 0;
    const render = () => {
      const page = readPage(text, index);
      content.setText(page.text);
      content.scrollTop = 0;
      counter.setText((index + 1) + " / " + page.total + (index + 1 === page.total ? " · " + this.ending(text) : ""));
      prev.disabled = index === 0;
      next.disabled = index + 1 >= page.total;
    };
    prev.onClickEvent(() => { if (!prev.disabled) { index--; render(); } });
    next.onClickEvent(() => { if (!next.disabled) { index++; render(); } });
    render();
  }

  private ending(value: string) {
    if (!value) return $("ui.long_merge.empty");
    return value.endsWith("\r\n") ? "CRLF" : value.endsWith("\n") ? "LF" : value.endsWith("\r") ? "CR" : $("ui.long_merge.no_break");
  }

  private createSectionEditor(container: HTMLElement, plan: Extract<SectionPlan, { sections: MergeSection[] }>, status: HTMLElement) {
    const { sections, changes } = plan;
    const form = container.createDiv({ cls: "fns-long-form" });
    const nav = form.createDiv({ cls: "conflict-diff-nav" });
    const prev = nav.createEl("button", { text: $("ui.long_merge.prev") });
    const count = nav.createSpan({ attr: { role: "status" } });
    const next = nav.createEl("button", { text: $("ui.long_merge.next") });
    const prevChange = nav.createEl("button", { text: $("ui.conflict.prev_diff") });
    const nextChange = nav.createEl("button", { text: $("ui.conflict.next_diff") });
    const wrap = form.createDiv({ cls: "conflict-resolve-diff-wrap" });
    const column = (title: string) => {
      const col = wrap.createDiv({ cls: "conflict-diff-col" });
      const header = col.createDiv({ cls: "conflict-col-header" });
      header.createEl("strong", { text: title });
      const label = col.createDiv({ cls: "fns-long-label" });
      return { col, header, label };
    };
    const sides = (["local", "remote"] as const).map(side => {
      const title = side === "local" ? $("ui.conflict.local_title") : $("ui.conflict.server_title");
      const { col, header, label } = column(title);
      const apply = header.createEl("button", { text: side === "local" ? $("ui.long_merge.use_local") : $("ui.long_merge.use_remote") });
      const text = col.createEl("pre", { cls: "fns-long-text", attr: { tabindex: "0", "aria-label": title } });
      return { side, label, apply, text };
    });
    const title = $("ui.conflict.final_title");
    const { col, header, label } = column(title);
    const undo = header.createEl("button", { text: $("ui.long_merge.draft") });
    const editor = col.createEl("textarea", { cls: "fns-long-text", attr: { "aria-label": title } });
    const { setActiveTab } = this.createTabs(form, wrap);
    const actions = form.createDiv({ cls: "conflict-resolve-actions" });
    const review = actions.createEl("button", { text: $("ui.long_merge.review"), cls: "mod-cta" });
    actions.createEl("button", { text: $("ui.button.cancel") }).onClickEvent(() => this.close());

    let index = changes[0] ?? 0;
    let size = this.localContent.length;
    let invalid = false;
    const showChoice = () => {
      const part = sections[index];
      const source = part.merged === part.local ? $("ui.conflict.local_title") :
        part.merged === part.remote ? $("ui.conflict.server_title") : $("ui.long_merge.edited");
      label.setText(source + " · " + this.ending(part.merged));
      undo.disabled = part.draft === undefined || part.draft === part.merged || invalid;
      review.disabled = invalid;
      for (const item of sides) item.apply.disabled = invalid;
      prev.disabled = invalid || index === 0;
      next.disabled = invalid || index + 1 === sections.length;
      prevChange.disabled = nextChange.disabled = invalid || changes.length === 0;
      editor.setAttribute("aria-invalid", String(invalid));
    };
    const render = () => {
      const part = sections[index];
      const change = changes.indexOf(index);
      const mark = change < 0 ? $("ui.long_merge.same") : $("ui.conflict.diff_position", { current: change + 1, total: changes.length });
      count.setText((index + 1) + " / " + sections.length + " · " + mark);
      for (const item of sides) {
        const source = part[item.side];
        const line = item.side === "local" ? part.localLine : part.remoteLine;
        item.label.setText($("ui.long_merge.start", { line }) + " · " + this.ending(source));
        item.text.setText(source);
        item.text.scrollTop = 0;
      }
      editor.value = part.merged.replace(/\r\n?/g, "\n");
      editor.scrollTop = 0;
      showChoice();
    };
    const setValue = (raw: string, manual: boolean) => {
      const part = sections[index];
      const nextSize = size - part.merged.length + raw.length;
      if (raw.length > EDIT_LIMIT || nextSize > NOTE_LIMIT || invalidNoteText(raw)) {
        if (!manual) {
          new Notice($("ui.long_merge.edit_limit"));
          return;
        }
        if (!invalid) status.setText($("ui.long_merge.edit_limit"));
        invalid = true;
        showChoice();
        return;
      }
      if (invalid) status.setText($("ui.long_merge.help"));
      invalid = false;
      size = nextSize;
      part.merged = raw;
      if (manual) {
        part.draft = raw;
        showChoice();
      } else {
        render();
        setActiveTab(2);
        editor.focus();
      }
    };
    editor.addEventListener("input", () => {
      const value = editor.value;
      setValue(value.length > EDIT_LIMIT ? value : restoreBreaks(sections[index].merged, value), true);
    });
    for (const item of sides) {
      item.apply.onClickEvent(() => { if (!invalid) setValue(sections[index][item.side], false); });
    }
    undo.onClickEvent(() => {
      const draft = sections[index].draft;
      if (draft !== undefined && !invalid) setValue(draft, false);
    });
    const move = (target: number) => {
      if (invalid || target < 0 || target >= sections.length) return;
      index = target;
      render();
    };
    prev.onClickEvent(() => move(index - 1));
    next.onClickEvent(() => move(index + 1));
    prevChange.onClickEvent(() => {
      const i = changes.findIndex(n => n >= index);
      move(changes[i <= 0 ? changes.length - 1 : i - 1] ?? index);
    });
    nextChange.onClickEvent(() => move(changes.find(n => n > index) ?? changes[0] ?? index));
    review.onClickEvent(() => {
      if (invalid || this.resolved) return;
      // Freeze exactly what the user will inspect. The submit path never reads
      // the currently visible textarea/page as if it were the entire document.
      // An edited blank line immediately after a CR must stay a second
      // newline. Unedited cuts (always complete lines) never need this.
      let previousCR = false;
      const merged = sections.map(part => {
        const text = part.merged;
        if (!text) return "";
        const separate = previousCR && text.startsWith("\n");
        previousCR = text.endsWith("\r");
        return separate ? "\r" + text : text;
      }).join("");
      if (merged.length > NOTE_LIMIT) {
        new Notice($("ui.long_merge.edit_limit"));
        return;
      }
      form.addClass("fns-long-hidden");
      const preview = container.createDiv({ cls: "fns-long-form" });
      status.setText($("ui.long_merge.preview"));
      this.createReader(preview, title, merged);
      const back = preview.createEl("button", { text: $("ui.long_merge.back") });
      back.onClickEvent(() => {
        if (this.resolved) return;
        preview.remove();
        form.removeClass("fns-long-hidden");
        status.setText($("ui.long_merge.help"));
        review.focus();
      });
      this.createActions(preview, () => merged);
      back.focus();
    });
    render();
  }

  private createTabs(container: HTMLElement, diffWrap: HTMLElement, onSelect?: () => void) {
    // Compact tab switcher for narrow windows and mobile: insert a tab bar before the diff columns
    // 窄屏与移动端标签切换器：在差异列之前插入标签栏，窄屏每次只显示一列
    const tabBar = container.createDiv({
      cls: "conflict-resolve-tab-bar",
      attr: {
        role: "tablist",
        "aria-label": $("ui.conflict.tabs_label") || "版本切换",
      },
    });
    container.insertBefore(tabBar, diffWrap);

    const colEls = Array.from(diffWrap.children) as HTMLElement[];
    const tabLabels = [
      $("ui.conflict.local_title") || "本地版本",
      $("ui.conflict.server_title") || "远端版本",
      $("ui.conflict.final_title") || "解决冲突内容",
    ];
    const tabBtns: HTMLElement[] = [];
    const idPrefix = `conflict-resolve-${++conflictResolveModalSeq}`;
    const tabIds = colEls.map((_, idx) => `${idPrefix}-tab-${idx}`);
    const panelIds = colEls.map((_, idx) => `${idPrefix}-panel-${idx}`);

    // Wide screens keep all three columns visible. Only the narrow-screen CSS hides
    // inactive columns, so never mark them aria-hidden here.
    // 宽屏三栏始终可见，仅窄屏样式通过 display 隐藏非当前列，不设置 aria-hidden。
    colEls.forEach((col, idx) => {
      col.setAttribute("role", "tabpanel");
      col.id = panelIds[idx];
      col.setAttribute("aria-labelledby", tabIds[idx]);
    });

    const setActiveTab = (idx: number, options: { focus?: boolean } = {}) => {
      const nextIdx = ((idx % tabBtns.length) + tabBtns.length) % tabBtns.length;
      tabBtns.forEach((btn, i) => {
        const active = i === nextIdx;
        btn.toggleClass("is-active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
        btn.tabIndex = active ? 0 : -1;
      });
      colEls.forEach((col, i) => col.toggleClass("tab-active", i === nextIdx));
      if (options.focus) tabBtns[nextIdx]?.focus();
      onSelect?.();
    };

    tabLabels.forEach((label, idx) => {
      const btn = tabBar.createEl("button", {
        text: label,
        cls: "conflict-tab-btn",
        attr: {
          type: "button",
          role: "tab",
          id: tabIds[idx],
          "aria-selected": "false",
          "aria-controls": panelIds[idx],
          tabindex: "-1",
        },
      });
      tabBtns.push(btn);
      btn.onClickEvent(() => setActiveTab(idx));
      btn.addEventListener("keydown", (e: KeyboardEvent) => {
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabBtns.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabBtns.length) % tabBtns.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabBtns.length - 1;
        else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setActiveTab(idx);
          return;
        }
        if (nextIdx !== -1) {
          e.preventDefault();
          setActiveTab(nextIdx, { focus: true });
        }
      });
    });

    // Default: show the editor column (right, index 2) so user can immediately edit
    // 默认激活右侧编辑列，用户可直接开始编辑
    setActiveTab(2);
    return { tabBar, setActiveTab };
  }

  private createActions(container: HTMLElement, read: () => string) {
    // Bottom Actions // 底部功能按钮行
    const actionEl = container.createDiv({ cls: "conflict-resolve-actions" });

    // Confirm Resolve Button // 确认解决
    const resolveBtn = actionEl.createEl("button", {
      text: $("ui.conflict.menu_item") || "解决冲突",
      cls: "mod-cta"
    });
    resolveBtn.onClickEvent(async () => {
      if (this.resolved) return;
      if (!this.currentTarget()) {
        new Notice($("ui.long_merge.stale"));
        return;
      }
      // 只读模式下冲突处置会上传/改远端：整体拒绝，先于任何本地覆盖（含配置写回与备份清理）
      // In read-only mode conflict resolution would upload / change the remote: reject it before
      // any local overwrite (including the config write-back and backup cleanup)
      if (readonlyResolutionBlocked(this.plugin)) {
        new Notice($("ui.conflict.readonly_blocked") || "只读同步模式已开启，请先关闭后再处理冲突");
        return;
      }
      if (this.kind === "note" && !this.canSubmitNote()) {
        new Notice($("ui.long_merge.unavailable"));
        return;
      }
      this.resolved = true;
      resolveBtn.disabled = true;
      cancelBtn.disabled = true;

      // 动态在按钮最前面插入旋转的加载图标
      const loaderSpan = resolveBtn.createSpan({ cls: "fns-btn-loader" });
      setIcon(loaderSpan, "loader-2");
      resolveBtn.prepend(loaderSpan);
      if (this.kind === "note") resolveBtn.setAttribute("aria-busy", "true");

      try {
        // Use raw textarea content directly — no diff markup to clean // 直接使用编辑器纯文本，无需清洗差异标记
        const finalContent = read();

        if (this.kind === "setting") {
          await this.applySettingResolution(finalContent);
          this.close();
          return;
        }

        if (await this.submitResolvedNote(finalContent)) {
          this.close();
          return;
        }
        if (!this.closed) new Notice($("ui.long_merge.stale"));
      } catch {
        if (!this.closed) new Notice($("ui.conflict.action_failed"));
      } finally {
        this.resolved = false;
        loaderSpan.remove();
        resolveBtn.setAttribute("aria-busy", "false");
        resolveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });

    // 无基线配置的暂留不是“解决”：不改本地、不清冻结，也不产生远端写入。
    if (this.kind === "setting" && this.conflictReason === "no_baseline") {
      const keepLocalBtn = actionEl.createEl("button", { text: $("ui.conflict.setting_keep_local") });
      keepLocalBtn.onClickEvent(() => {
        new Notice($("ui.conflict.setting_kept_local"));
        this.close();
      });
    }

    // Cancel Button // 稍后处理
    const cancelBtn = actionEl.createEl("button", {
      text: $("ui.button.cancel") || "稍后处理"
    });
    cancelBtn.onClickEvent(() => {
      this.close();
    });
  }

  /**
   * Creates a read-only diff column (left or middle) with line numbers and color highlighting.
   * 创建只读差异列（左栏或中栏），带行号和颜色高亮，样式类似笔记历史详情。
   */
  private createDiffColumn(
    parent: HTMLElement,
    title: string,
    diffLines: DiffLine[],
    actionText?: string,
    actionCallback?: () => void
  ): HTMLDivElement {
    const col = parent.createDiv({ cls: "conflict-diff-col" });

    // Header // 标题栏
    const header = col.createDiv({ cls: "conflict-col-header" });
    const titleEl = header.createDiv({ cls: "col-title" });
    titleEl.createSpan({ text: title });
    // Legend badges // 图例标签
    titleEl.createSpan({ cls: "tag-add", text: $("ui.history.added") || "+新增" });
    titleEl.createSpan({ cls: "tag-delete", text: $("ui.history.deleted") || "-删除" });

    // Button group // 按钮组
    const btnGroup = header.createDiv({ cls: "col-btn-group" });

    // Copy button only when there is a per-line diff to copy
    // 仅当存在逐行差异内容时才提供复制按钮（大文件跳过 diff 时不渲染）
    if (diffLines.length > 0) {
      const fullContent = diffLines
        .filter(l => l.type !== "delete")
        .map(l => l.text)
        .join("\n");
      const copyBtn = btnGroup.createEl("button", { text: $("ui.history.copy") || "复制" });
      copyBtn.onClickEvent(() => {
        void navigator.clipboard.writeText(fullContent).then(() => {
          copyBtn.setText($("ui.history.copied") || "已复制");
          window.setTimeout(() => copyBtn.setText($("ui.history.copy") || "复制"), 2000);
        });
      });
    }

    // Action button if provided // 如果提供了自定义动作按钮（如“使用本地”/“使用云端”）则渲染它
    if (actionText && actionCallback) {
      const actionBtn = btnGroup.createEl("button", { text: actionText });
      actionBtn.onClickEvent(() => {
        actionCallback();
      });
    }

    // Diff content area // 差异内容展示区
    const content = col.createDiv({ cls: "conflict-diff-content" });

    // Large-file fallback: diff was skipped in computeDiffLines, show a hint
    // instead of per-line rendering to keep the modal responsive.
    // 大文件降级：computeDiffLines 已跳过差异计算，这里改为显示提示，避免逐行渲染卡死。
    if (diffLines.length === 0) {
      content.createDiv({
        cls: "conflict-diff-skipped",
        text: $("ui.conflict.diff_skipped") ||
          "文件较大，已跳过逐行差异对比。可点击上方按钮选用本地/远端版本，或在右侧编辑器直接编辑。"
      });
      return content;
    }

    // Render each diff line // 渲染每一行差异
    diffLines.forEach(line => {
      const lineEl = content.createDiv({
        cls: `history-detail-line type-${line.type}`
      });

      // Line number cell // 行号单元格
      lineEl.createDiv({
        cls: "line-number",
        text: line.lineNumber !== undefined ? String(line.lineNumber) : ""
      });

      // Line content cell // 行内容单元格
      lineEl.createDiv({
        cls: "line-content",
        text: line.text
      });

      // Single line apply button for added lines only (hover on desktop, persistent tap icon on mobile)
      // 仅对新增（add）行渲染单行应用按钮（桌面端 hover 浮现，移动端常驻触控图标）
      if (line.type === "add") {
        const applyBtn = lineEl.createDiv({
          cls: "line-apply-btn",
          attr: {
            title: $("ui.conflict.apply_line_title") || "追加此行到冲突解决",
            "aria-label": $("ui.conflict.apply_line_title") || "追加此行到冲突解决"
          }
        });
        setIcon(applyBtn, "arrow-right");
        applyBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.applyLineToEditor(line);
        });
      }
    });

    return content;
  }

  /**
   * Appends a single line from diff columns to the end of the corresponding line in the merged content editor.
   * 将对比栏中的新增行内容追加到最终冲突解决编辑器对应行文字的末尾。
   */
  private applyLineToEditor(line: DiffLine): void {
    if (!this.editorEl) return;

    const lines = this.editorEl.value.split(/\r?\n/);
    const targetIdx = line.lineNumber !== undefined ? line.lineNumber - 1 : lines.length;

    if (targetIdx >= 0 && targetIdx < lines.length) {
      lines[targetIdx] = lines[targetIdx] + line.text;
    } else {
      lines.push(line.text);
    }

    this.editorEl.value = lines.join("\n");
    this.editorEl.dispatchEvent(new Event("input"));
    this.triggerFlashEffect();

    if (Platform.isMobile) {
      new Notice($("ui.conflict.applied_line_notice") || "已追加此行到冲突解决版本");
    }
  }

  /**
   * Creates the editable merged-content column (right column) with Use-Local/Use-Remote shortcuts.
   * 创建最终合并内容编辑列（右栏），支持一键填入本地/云端内容。
   */
  private createEditorColumn(parent: HTMLElement) {
    const col = parent.createDiv({ cls: "conflict-diff-col" });

    // Header // 标题栏
    const header = col.createDiv({ cls: "conflict-col-header" });
    header.createDiv({
      cls: "col-title",
      text: $("ui.conflict.final_title") || "解决冲突内容"
    });

    const btnGroup = header.createDiv({ cls: "col-btn-group" });

    // Copy button // 复制按钮
    const copyBtn = btnGroup.createEl("button", { text: $("ui.history.copy") || "复制" });
    copyBtn.onClickEvent(() => {
      void navigator.clipboard.writeText(textarea.value).then(() => {
        copyBtn.setText($("ui.history.copied") || "已复制");
        window.setTimeout(() => copyBtn.setText($("ui.history.copy") || "复制"), 2000);
      });
    });

    // Editor container wrapping line numbers and textarea // 编辑器容器，包裹行号和 textarea
    const editorContainer = col.createDiv({ cls: "conflict-editor-container" });
    this.editorContainerEl = editorContainer;

    // Line number container column // 行号条容器
    const lineNumbers = editorContainer.createDiv({ cls: "conflict-editor-line-numbers" });

    // Invisible shadow container for line wrap height calculations
    // 隐藏的影子容器，用于折行高度精确计算，确保行号条与换行内容行号绝对同步对齐
    const shadowDiv = editorContainer.createDiv({ cls: "conflict-editor-shadow" });

    // Editable textarea initialized with local content // 可编辑文本框，初始内容为本地最新内容
    const textarea = editorContainer.createEl("textarea", { cls: "conflict-editor-textarea" });
    textarea.value = this.localContent;

    // Helper to dynamically update the line numbers column with shadow element height measurements
    // 基于影子节点高度动态精确更新行号列表的辅助函数，解决 textarea 长文本自动折行导致的行号错位问题
    const updateLineNumbers = () => {
      const lines = textarea.value.split(/\r?\n/);
      
      // 1. Fill shadow div to measure real folded heights
      shadowDiv.empty();
      lines.forEach(lineText => {
        // Empty lines need a space to occupy vertical height
        shadowDiv.createDiv({ text: lineText || " " });
      });

      // 2. Clear lineNumbers and reconstruct matching measured heights
      lineNumbers.empty();
      const shadowChildren = shadowDiv.children;
      for (let i = 0; i < shadowChildren.length; i++) {
        const height = (shadowChildren[i] as HTMLElement).offsetHeight;
        const numDiv = lineNumbers.createDiv({ text: String(i + 1) });
        numDiv.style.height = `${height}px`;
      }
    };

    // Update numbers on input change // 当输入改变时更新行号
    textarea.addEventListener("input", updateLineNumbers);

    // Trigger update on resize to recalculate line wraps if window size changes
    // 监听模态框大小改变，重算换行高度，防止放大拉伸后行号高低不对称
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        if (!textarea.clientHeight) return;
        updateLineNumbers();
        // Keep scroll synced after resize
        lineNumbers.scrollTop = textarea.scrollTop;
      });
      observer.observe(textarea);

      // Clean up observer on close.
      // Capture the current onClose via bind() so the saved reference is not
      // affected by the this.onClose reassignment below. Using an arrow fn
      // (() => this.onClose()) here reads this.onClose lazily at call time,
      // which after the reassignment resolves back to the wrapper itself and
      // recurses until "Maximum call stack size exceeded".
      const originalOnClose = this.onClose.bind(this) as () => void;
      this.onClose = () => {
        observer.disconnect();
        originalOnClose();
      };
    }

    return { textarea, lineNumbers, updateLineNumbers };
  }

  /**
   * Triggers a smooth active highlight flash animation on the merged editor.
   * 触发合并框的亮高光闪烁动效，给用户清晰的填充反馈。
   */
  private triggerFlashEffect(): void {
    if (!this.editorContainerEl) return;
    
    this.editorContainerEl.removeClass("fns-editor-flash");
    void this.editorContainerEl.offsetWidth; // Force DOM reflow to make class toggling responsive on rapid clicks
    
    this.editorContainerEl.addClass("fns-editor-flash");
    
    window.setTimeout(() => {
      if (this.editorContainerEl) {
        this.editorContainerEl.removeClass("fns-editor-flash");
      }
    }, 50);
  }

  onClose() {
    this.closed = true;
    this.pendingAck?.cancel();
    this.viewId++;
    ConflictResolveModal.activePaths.delete(this.targetPath);
    this.contentEl.empty();
  }
}

export interface DiffHunkAnchor {
  localIndex: number;
  remoteIndex: number;
  editorLineNumber?: number;
}

/**
 * 收集左右差异栏中每段连续变更（hunk）的起始位置，用于打开时自动定位首个差异及上下跳转。
 * Collect start anchors of contiguous diff hunks across local/remote columns for auto-jump and prev/next navigation.
 */
export function collectDiffHunkAnchors(
  localDiffLines: DiffLine[],
  remoteDiffLines: DiffLine[]
): DiffHunkAnchor[] {
  const anchors: DiffHunkAnchor[] = [];
  const seenRemote = new Set<number>();

  // 替换块可能以删除行开头，删除行在结果编辑器中没有行号。
  // 定位到同一位置的首个保留/新增行；末尾纯删除则使用最后一行。
  const editorLineAt = (index: number) => {
    if (index < 0) return undefined;
    for (let i = index; i < localDiffLines.length; i++) {
      if (localDiffLines[i].lineNumber !== undefined) return localDiffLines[i].lineNumber;
    }
    for (let i = index - 1; i >= 0; i--) {
      if (localDiffLines[i].lineNumber !== undefined) return localDiffLines[i].lineNumber;
    }
    return undefined;
  };

  let inLocalHunk = false;
  for (let i = 0; i < localDiffLines.length; i++) {
    const line = localDiffLines[i];
    if (line.type !== "normal") {
      if (!inLocalHunk) {
        inLocalHunk = true;
        let remoteIdx = -1;
        if (line.baseLineNumber !== undefined) {
          remoteIdx = remoteDiffLines.findIndex(r => r.baseLineNumber === line.baseLineNumber);
        }
        if (remoteIdx === -1 && i < remoteDiffLines.length) {
          remoteIdx = i;
        }
        if (remoteIdx >= 0) seenRemote.add(remoteIdx);
        anchors.push({
          localIndex: i,
          remoteIndex: remoteIdx,
          editorLineNumber: editorLineAt(i),
        });
      }
    } else {
      inLocalHunk = false;
    }
  }

  let inRemoteHunk = false;
  for (let j = 0; j < remoteDiffLines.length; j++) {
    const line = remoteDiffLines[j];
    if (line.type !== "normal") {
      if (!inRemoteHunk) {
        inRemoteHunk = true;
        if (seenRemote.has(j)) continue;
        let localIdx = -1;
        if (line.baseLineNumber !== undefined) {
          localIdx = localDiffLines.findIndex(l => l.baseLineNumber === line.baseLineNumber);
        }
        if (localIdx === -1 && j < localDiffLines.length) {
          localIdx = j;
        }
        const overlapsExisting = anchors.some(a =>
          (localIdx >= 0 && Math.abs(a.localIndex - localIdx) <= 1) ||
          (a.remoteIndex >= 0 && Math.abs(a.remoteIndex - j) <= 1)
        );
        if (!overlapsExisting) {
          anchors.push({
            localIndex: localIdx,
            remoteIndex: j,
            editorLineNumber: editorLineAt(localIdx) ?? line.lineNumber,
          });
        }
      }
    } else {
      inRemoteHunk = false;
    }
  }

  return anchors.sort((a, b) => {
    const ka = a.localIndex >= 0 ? a.localIndex : a.remoteIndex;
    const kb = b.localIndex >= 0 ? b.localIndex : b.remoteIndex;
    return ka - kb;
  });
}

/**
 * Represents a single line in a Myers diff output.
 * 表示 Myers 差异算法输出的单行数据。
 */
export interface DiffLine {
  type: "normal" | "add" | "delete"; // Type of change // 变更类型
  text: string;                       // Line text content // 行文本内容
  lineNumber?: number;                // Visible line number in the new version // 在新版本中的显示行号
  baseLineNumber?: number;            // Mapped line number in the base/previous version // 对应在基础版本中的行号
}

/**
 * Computes a line-by-line Myers Diff and returns structured DiffLine array.
 * 计算旧文本和新文本之间的行级 Myers 差异，返回结构化的差异行数组。
 *
 * @param oldText - Base/previous version text // 基础（旧）版本文本
 * @param newText - New version text // 新版本文本
 */
export function computeDiffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split(/\r\n?|\n/);
  const newLines = newText.split(/\r\n?|\n/);
  const M = oldLines.length;
  const N = newLines.length;

  // Performance guard: the LCS DP below is O(M*N) in both time and space and
  // runs synchronously on the UI thread. For large attachments (e.g. big
  // drawio diagrams or JSON dumps) this freezes the modal for a long time and
  // can exhaust memory. When the input exceeds a safe threshold, skip the diff
  // and return an empty array; createDiffColumn then renders a hint instead of
  // per-line rendering, and the user can still pick "use local" / "use remote"
  // or edit manually.
  // 性能保护：下方的 LCS 动态规划为 O(M*N) 时间与空间复杂度，且在 UI 线程同步执行。
  // 对大型附件（如较大的 drawio 图、JSON 导出）会长时间卡住弹窗甚至耗尽内存。
  // 当输入超过安全阈值时跳过差异计算并返回空数组，createDiffColumn 会改为渲染提示，
  // 用户仍可「使用本地/使用远端」或手动编辑来解决冲突。
  if (M > DIFF_LINES || N > DIFF_LINES || M * N > DIFF_CELLS) {
    return [];
  }

  // Build LCS dynamic-programming table // 构建 LCS 动态规划表
  const dp: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(0));
  for (let i = 1; i <= M; i++) {
    for (let j = 1; j <= N; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Traceback to build diff result // 回溯构建差异结果
  const result: DiffLine[] = [];
  let i = M, j = N;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ 
        type: "normal", 
        text: oldLines[i - 1],
        baseLineNumber: i 
      });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ 
        type: "add", 
        text: newLines[j - 1] 
      });
      j--;
    } else {
      result.push({ 
        type: "delete", 
        text: oldLines[i - 1],
        baseLineNumber: i 
      });
      i--;
    }
  }
  result.reverse();

  // Assign visible line numbers and propagate baseLineNumbers for added lines
  // 分配显示行号，并为新增行推导出最近的 Base 行号以便进行同步定位
  let lineNumberCounter = 1;
  let lastBaseLineNumber = 0;
  for (const line of result) {
    if (line.type !== "delete") {
      line.lineNumber = lineNumberCounter++;
    }

    if (line.baseLineNumber !== undefined) {
      lastBaseLineNumber = line.baseLineNumber;
    } else {
      // For added lines, bind to the last known baseLineNumber
      // 新增行绑定至上一有效 Base 行号以对齐滚动
      line.baseLineNumber = lastBaseLineNumber;
    }
  }

  return result;
}

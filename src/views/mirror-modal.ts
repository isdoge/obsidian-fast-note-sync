import { Modal } from 'obsidian';
import type FastSync from '../main';
import { $ } from '../i18n/lang';
import { previewMirror } from '../lib/sync/mirror';
import type { Direction } from '../lib/sync/mirror_plan';
import { dumpError, showSyncNotice } from '../lib/utils/helpers';

type MirrorDirectionKey = 'ui.mirror.push' | 'ui.mirror.pull';
const directionKey = (direction: Direction): MirrorDirectionKey => `ui.mirror.${direction}`;

export class MirrorModal extends Modal {
  private closed = false;
  private cancel?: () => void;

  constructor(private plugin: FastSync, private direction: Direction) { super(plugin.app); }

  onOpen() {
    this.titleEl.setText($(directionKey(this.direction)));
    this.contentEl.setText($('ui.mirror.scan'));
    void this.preview().catch(error => {
      if (this.closed) return;
      dumpError('Mirror preview', error);
      const reason = error instanceof Error ? error.message : '';
      this.contentEl.setText(reason === 'Mirror mass deletion blocked' ? $('ui.mirror.mass') :
        reason === 'Mirror needs trash' ? $('ui.mirror.trash') :
        reason === 'Mirror unavailable or busy' ? $('ui.mirror.busy') : $('ui.mirror.unavailable'));
    });
  }

  private async preview() {
    const task = await previewMirror(this.plugin, this.direction, () => this.closed);
    if (this.closed) return;
    const { writes, removals, skipped } = task.plan;
    const total = writes.length + removals.length;
    const overwrite = writes.filter(step => step.to).length;
    const el = this.contentEl;
    el.empty();
    el.createEl('p', { text: $('ui.mirror.plan', { vault: this.plugin.settings.vault,
      create: writes.length - overwrite, overwrite, remove: removals.length, skip: skipped.size }) });
    if (!total) return;
    el.createEl('p', { text: this.direction === 'push' ? $('ui.mirror.remote') : $('ui.mirror.local') });
    el.createEl('p', { text: $('ui.mirror.warning') });
    for (const group of [removals, writes]) {
      if (!group.length) continue;
      const details = el.createEl('details');
      details.createEl('summary', { text: group === removals ? $('ui.mirror.remove') : $('ui.mirror.write') });
      const list = details.createEl('ul');
      let next = 0;
      const more = details.createEl('button', { text: $('ui.mirror.more') });
      const page = () => {
        for (const step of group.slice(next, next + 100)) {
          list.createEl('li', { text: `${step.from ? step.to ? '↻' : '+' : '−'} ${step.path}` });
          next++;
        }
        if (next >= group.length) more.remove();
      };
      more.onclick = page;
      page();
    }
    const status = el.createEl('p', { attr: { role: 'status' } });
    const actions = el.createDiv('modal-button-container');
    const confirm = actions.createEl('button', { cls: 'mod-warning', text: $(directionKey(this.direction)) });
    actions.createEl('button', { text: $('ui.button.cancel') }).onclick = () => this.close();
    confirm.onclick = () => {
      confirm.disabled = true;
      this.cancel = task.cancel;
      let done = 0;
      const progress = (completed: number) => {
        done = completed;
        status.setText($('ui.mirror.progress', { done, total, remaining: total - done }));
      };
      progress(0);
      void task.execute(progress).then(() => {
        showSyncNotice($('ui.mirror.done'));
        this.close();
      }).catch(error => {
        dumpError('Mirror stopped', error);
        const message = $('ui.mirror.stopped', { done, total, remaining: total - done });
        if (this.closed) showSyncNotice(message);
        else {
          status.setText(message);
          actions.createEl('button', { text: $('ui.mirror.refresh') }).onclick = () => {
            this.close();
            new MirrorModal(this.plugin, this.direction).open();
          };
        }
      });
    };
  }

  onClose() {
    this.closed = true;
    this.cancel?.();
    this.contentEl.empty();
  }
}

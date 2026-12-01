import { execHost, type CloudHost } from './cloud-api';
import {
  describeFailure, eligibility, formatBatchReport, formatDuration, riskyReasons, runWithConcurrency, statusOf, STATUS_LABEL,
  type BatchHost, type ExecResult, type ExecStatus,
} from './batch-logic';
import './batch-page.css';

// 同时最多登录三台：每台是一条独立的短会话，并发太高会同时向多台服务器发起登录。
const CONCURRENCY = 3;
const HISTORY_KEY = 'edgessh.batch-history.v1';
const HISTORY_MAX = 10;

interface Row { host: BatchHost; status: ExecStatus; result?: ExecResult }

/** 批量执行页：选若干主机，用同一条命令并行执行，逐台查看结果。 */
export class BatchPage {
  readonly root = document.createElement('main');
  private hosts: BatchHost[] = [];
  private readonly selected = new Set<string>();
  private rows: Row[] = [];
  private readonly expanded = new Set<string>();
  private running = false;
  private cancelled = false;
  private startedAt = 0;
  private lastCommand = '';
  private lastTimeoutMs = 30_000;
  private filter = '';

  constructor() {
    this.root.className = 'batch-page';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="home-section-heading"><div><p class="home-eyebrow">BATCH EXEC</p>
        <h1 tabindex="-1">批量执行</h1><p>选几台主机，跑同一条命令，逐台看结果。命令以非交互方式执行，不分配终端。</p></div></header>
      <div class="batch-grid">
        <section class="batch-panel" aria-labelledby="batch-hosts-heading">
          <div class="batch-panel-heading"><h2 id="batch-hosts-heading">选择主机</h2><span data-count role="status">已选 0 台</span></div>
          <input class="batch-filter" type="search" placeholder="筛选名称、地址、分组或备注" aria-label="筛选主机" data-filter autocomplete="off">
          <div class="batch-host-tools"><button class="home-text-button" type="button" data-select-all>全选可执行的主机</button><button class="home-text-button" type="button" data-clear>清空</button></div>
          <div class="batch-hosts" data-hosts role="group" aria-label="主机列表"></div>
        </section>
        <section class="batch-panel" aria-labelledby="batch-command-heading">
          <div class="batch-panel-heading"><h2 id="batch-command-heading">命令</h2>
            <label class="batch-timeout">超时<select data-timeout aria-label="单台主机的超时时间">
              <option value="10000">10 秒</option><option value="30000" selected>30 秒</option><option value="60000">60 秒</option><option value="120000">120 秒</option></select></label></div>
          <textarea class="batch-command" data-command rows="6" spellcheck="false" autocomplete="off" placeholder="例如：df -h　（Ctrl/⌘ + Enter 直接执行）" aria-label="要执行的命令"></textarea>
          <p class="batch-hint">在每台主机上以登录 shell 的 <code>sh -c</code> 执行，标准输入立即结束。主机需要已保存凭据，并在终端里确认过指纹。</p>
          <div class="batch-history" data-history hidden><span>最近执行：</span><div class="batch-history-list" data-history-list></div></div>
          <p class="batch-warning" data-warning role="alert" hidden></p>
          <div class="batch-actions"><button class="home-button primary" type="button" data-run disabled>执行</button>
            <button class="home-button" type="button" data-cancel hidden>停止后续执行</button></div>
        </section>
      </div>
      <section class="batch-panel batch-results" aria-labelledby="batch-results-heading" data-results hidden>
        <div class="batch-panel-heading"><h2 id="batch-results-heading">执行结果</h2><span data-progress role="status"></span>
          <span class="batch-result-tools"><button class="home-text-button" type="button" data-expand>全部展开</button>
            <button class="home-text-button" type="button" data-copy>复制报告</button><button class="home-text-button" type="button" data-export>导出 Markdown</button></span></div>
        <p class="batch-summary" data-summary></p>
        <div class="batch-rows" data-rows></div>
      </section>
      <dialog class="host-dialog batch-dialog" aria-labelledby="batch-confirm-heading">
        <form method="dialog" class="batch-confirm" data-confirm-form>
          <h2 id="batch-confirm-heading">确认批量执行</h2>
          <p class="batch-confirm-lead" data-confirm-lead></p>
          <div class="batch-confirm-warning" data-risk hidden><strong>这条命令包含高风险操作</strong><ul data-risk-list></ul></div>
          <pre class="batch-confirm-command" data-confirm-command></pre>
          <div class="batch-confirm-hosts" data-confirm-hosts></div>
          <label class="batch-confirm-check" data-risk-check hidden><input type="checkbox" data-risk-checkbox required>我已核对目标主机与命令，接受在一台主机上执行会同时发生在所有主机上。</label>
          <div class="dialog-actions"><button class="home-button" type="button" data-confirm-cancel>取消</button>
            <button class="home-button primary" type="submit" data-confirm-ok>确认执行</button></div>
        </form>
      </dialog>`;
    this.get('[data-filter]').addEventListener('input', () => { this.filter = (this.get('[data-filter]') as HTMLInputElement).value; this.renderHosts(); });
    this.get('[data-select-all]').addEventListener('click', () => {
      for (const host of this.visibleHosts()) if (eligibility(host).ok) this.selected.add(host.id);
      this.renderHosts();
    });
    this.get('[data-clear]').addEventListener('click', () => { this.selected.clear(); this.renderHosts(); });
    this.get('[data-command]').addEventListener('input', () => this.updateWarning());
    this.get('[data-command]').addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void this.openConfirm(); }
    });
    this.get('[data-run]').addEventListener('click', () => void this.openConfirm());
    this.get('[data-cancel]').addEventListener('click', () => { this.cancelled = true; this.get('[data-cancel]').textContent = '正在停止，等已启动的主机返回…'; });
    this.get('[data-expand]').addEventListener('click', () => this.toggleAll());
    this.get('[data-copy]').addEventListener('click', () => void this.copyReport());
    this.get('[data-export]').addEventListener('click', () => this.exportReport());
    this.get('[data-confirm-cancel]').addEventListener('click', () => this.get<HTMLDialogElement>('.batch-dialog').close());
    this.get('[data-confirm-form]').addEventListener('submit', (event) => {
      event.preventDefault();
      this.get<HTMLDialogElement>('.batch-dialog').close();
      void this.run();
    });
    this.renderHistory();
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts.map((host) => ({
      id: host.id, name: host.name, group: host.group, host: host.host, port: host.port, username: host.username,
      hasCredential: host.hasCredential, fingerprint: host.fingerprint, note: host.note,
    }));
    const ids = new Set(this.hosts.map((host) => host.id));
    for (const id of [...this.selected]) if (!ids.has(id)) this.selected.delete(id);
    this.renderHosts();
  }

  show(): void { this.root.hidden = false; this.get('h1').focus(); }

  hide(): void { this.root.hidden = true; }

  private visibleHosts(): BatchHost[] {
    const query = this.filter.trim().toLowerCase();
    return this.hosts.filter((host) => !query || [host.name, host.host, host.username, host.group, host.note ?? ''].join(' ').toLowerCase().includes(query));
  }

  private eligibleHosts(): BatchHost[] { return this.hosts.filter((host) => this.selected.has(host.id) && eligibility(host).ok); }

  private renderHosts(): void {
    const list = this.get('[data-hosts]'); list.replaceChildren();
    const hosts = this.visibleHosts();
    if (!hosts.length) {
      const empty = document.createElement('p'); empty.className = 'batch-empty';
      empty.textContent = this.hosts.length ? '没有匹配的主机。' : '还没有主机，先在总览里添加。';
      list.append(empty);
    }
    for (const group of [...new Set(hosts.map((host) => host.group))]) {
      const heading = document.createElement('h3'); heading.className = 'host-group-heading'; heading.textContent = group; list.append(heading);
      for (const host of hosts.filter((item) => item.group === group)) {
        const eligible = eligibility(host);
        const label = document.createElement('label'); label.className = `batch-host${eligible.ok ? '' : ' ineligible'}`;
        const input = document.createElement('input'); input.type = 'checkbox'; input.value = host.id;
        input.checked = this.selected.has(host.id); input.disabled = !eligible.ok || this.running;
        input.dataset.hostId = host.id;
        input.setAttribute('aria-label', `选择 ${host.name}`);
        input.addEventListener('change', () => { if (input.checked) this.selected.add(host.id); else this.selected.delete(host.id); this.updateCount(); });
        const name = document.createElement('span'); name.className = 'batch-host-name'; name.textContent = host.name;
        const meta = document.createElement('span'); meta.className = 'batch-host-meta'; meta.textContent = `${host.username}@${host.host}:${host.port}`;
        const detail = document.createElement('span'); detail.className = 'batch-host-detail';
        detail.textContent = eligible.ok ? (host.note ?? '') : eligible.reason;
        if (!eligible.ok) label.title = eligible.reason;
        label.append(input, name, meta, detail);
        list.append(label);
      }
    }
    this.updateCount();
  }

  private updateCount(): void {
    const count = this.eligibleHosts().length;
    this.get('[data-count]').textContent = `已选 ${this.selected.size} 台${count !== this.selected.size ? `，可执行 ${count} 台` : ''}`;
    const run = this.get<HTMLButtonElement>('[data-run]');
    run.disabled = this.running || count === 0;
    run.textContent = this.running ? '执行中…' : `在 ${count} 台主机上执行`;
  }

  private updateWarning(): void {
    const reasons = riskyReasons(this.get<HTMLTextAreaElement>('[data-command]').value);
    const warning = this.get('[data-warning]');
    warning.hidden = reasons.length === 0;
    if (reasons.length) warning.textContent = `包含高风险操作：${reasons.join('；')}。执行前会再次确认。`;
  }

  private async openConfirm(): Promise<void> {
    const targets = this.eligibleHosts();
    const command = this.get<HTMLTextAreaElement>('[data-command]').value;
    if (this.running || !targets.length || !command.trim()) return;
    const reasons = riskyReasons(command);
    this.get('[data-confirm-lead]').textContent = `将在 ${targets.length} 台主机上执行同一条命令，超时 ${Number(this.get<HTMLSelectElement>('[data-timeout]').value) / 1000} 秒。`;
    this.get('[data-confirm-command]').textContent = command;
    const hostsBox = this.get('[data-confirm-hosts]'); hostsBox.replaceChildren();
    for (const host of targets) {
      const item = document.createElement('span'); item.className = 'batch-confirm-host';
      item.textContent = `${host.name}（${host.username}@${host.host}:${host.port}）`; hostsBox.append(item);
    }
    const risk = this.get('[data-risk]'); risk.hidden = reasons.length === 0;
    const list = this.get('[data-risk-list]'); list.replaceChildren();
    for (const reason of reasons) { const item = document.createElement('li'); item.textContent = reason; list.append(item); }
    const check = this.get<HTMLInputElement>('[data-risk-checkbox]'); check.checked = false; check.required = reasons.length > 0;
    this.get('[data-risk-check]').hidden = reasons.length === 0;
    const dialog = this.get<HTMLDialogElement>('.batch-dialog');
    dialog.showModal();
    (reasons.length ? check : this.get('[data-confirm-ok]')).focus();
  }

  private async run(): Promise<void> {
    const targets = this.eligibleHosts();
    const command = this.get<HTMLTextAreaElement>('[data-command]').value;
    const timeoutMs = Number(this.get<HTMLSelectElement>('[data-timeout]').value);
    if (this.running || !targets.length || !command.trim()) return;
    this.running = true; this.cancelled = false; this.startedAt = Date.now();
    this.lastCommand = command; this.lastTimeoutMs = timeoutMs;
    this.rows = targets.map((host) => ({ host, status: 'pending' }));
    this.expanded.clear();
    this.rememberCommand(command);
    const cancel = this.get<HTMLButtonElement>('[data-cancel]'); cancel.hidden = false; cancel.textContent = '停止后续执行';
    this.get('[data-results]').hidden = false;
    this.renderHosts(); this.renderResults();
    const execute = async (host: BatchHost): Promise<ExecResult> => {
      this.setStatus(host.id, 'running');
      try { return await execHost(host.id, command, timeoutMs); }
      catch (error) {
        return {
          exitCode: null, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          durationMs: 0, latencyMs: null, connectMs: null,
          failure: { kind: 'request', message: error instanceof Error ? error.message : '请求失败' },
        };
      }
    };
    try {
      const outcomes = await runWithConcurrency(targets, CONCURRENCY,
        async (host) => { const result = await execute(host); this.complete(host.id, result); return result; }, () => this.cancelled);
      for (const outcome of outcomes) if (outcome.skipped) this.setStatus(outcome.item.id, 'skipped');
    } finally {
      this.running = false;
      cancel.hidden = true;
      this.renderHosts(); this.renderResults();
    }
  }

  private rowOf(id: string): Row | undefined { return this.rows.find((row) => row.host.id === id); }

  private setStatus(id: string, status: ExecStatus): void {
    const row = this.rowOf(id); if (!row) return;
    row.status = status; this.renderResults();
  }

  private complete(id: string, result: ExecResult): void {
    const row = this.rowOf(id); if (!row) return;
    row.result = result; row.status = statusOf('running', result) ?? 'error';
    // 出错或退出码非 0 的行默认展开，省得再点一次。
    if (row.status !== 'success') this.expanded.add(id);
    this.renderResults();
  }

  private renderResults(): void {
    const finished = this.rows.filter((row) => statusOf(row.status, row.result) !== null || row.status === 'skipped').length;
    this.get('[data-progress]').textContent = this.rows.length ? `${finished} / ${this.rows.length} 台已返回${this.running ? '，执行中…' : ''}` : '';
    const counts = { success: 0, failed: 0, error: 0, skipped: 0 };
    for (const row of this.rows) { const status = statusOf(row.status, row.result); if (status) counts[status] += 1; else if (row.status === 'skipped') counts.skipped += 1; }
    this.get('[data-summary]').textContent = this.rows.length
      ? `成功 ${counts.success} · 退出码非 0 ${counts.failed} · 出错 ${counts.error} · 跳过 ${counts.skipped}`
      : '';
    const container = this.get('[data-rows]'); container.replaceChildren();
    for (const row of this.rows) {
      const { host, result } = row;
      const status = statusOf(row.status, row.result);
      const article = document.createElement('article');
      article.className = 'batch-row'; article.dataset.rowId = host.id; article.dataset.status = status ?? row.status;
      const header = document.createElement('div'); header.className = 'batch-row-heading';
      const mark = document.createElement('span'); mark.className = 'batch-row-status'; mark.textContent = STATUS_LABEL[status ?? row.status];
      const name = document.createElement('strong'); name.textContent = host.name;
      const meta = document.createElement('span'); meta.className = 'batch-row-meta';
      meta.textContent = result && !result.failure
        ? `退出码 ${result.exitCode === null ? '无' : result.exitCode}${result.signal ? `，信号 ${result.signal}` : ''} · ${formatDuration(result.durationMs)}`
        : `${host.username}@${host.host}:${host.port}`;
      header.append(mark, name, meta);
      if (result?.failure) { const error = document.createElement('span'); error.className = 'batch-row-error'; error.textContent = describeFailure(result.failure); header.append(error); }
      const hasOutput = Boolean(result?.stdout || result?.stderr);
      if (hasOutput) {
        const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'batch-row-toggle';
        toggle.setAttribute('aria-expanded', String(this.expanded.has(host.id)));
        toggle.setAttribute('aria-label', `${this.expanded.has(host.id) ? '收起' : '展开'} ${host.name} 的输出`);
        toggle.textContent = this.expanded.has(host.id) ? '收起输出' : '查看输出';
        toggle.addEventListener('click', () => {
          if (this.expanded.has(host.id)) this.expanded.delete(host.id); else this.expanded.add(host.id);
          this.renderResults();
        });
        header.append(toggle);
      }
      article.append(header);
      if (hasOutput && this.expanded.has(host.id)) {
        const pre = document.createElement('pre'); pre.className = 'batch-output';
        const parts: string[] = [];
        if (result!.stdout) parts.push(result!.stdout.replace(/\n$/, ''));
        if (result!.stderr) parts.push(`[stderr]\n${result!.stderr.replace(/\n$/, '')}`);
        if (result!.stdoutTruncated || result!.stderrTruncated) parts.push('[输出过长，已截断]');
        pre.textContent = parts.join('\n\n'); article.append(pre);
      }
      container.append(article);
    }
    const expandable = this.rows.filter((row) => row.result?.stdout || row.result?.stderr);
    const expand = this.get<HTMLButtonElement>('[data-expand]');
    expand.disabled = expandable.length === 0;
    expand.textContent = expandable.length && expandable.every((row) => this.expanded.has(row.host.id)) ? '全部收起' : '全部展开';
    this.updateCount();
  }

  private toggleAll(): void {
    const ids = this.rows.filter((row) => row.result?.stdout || row.result?.stderr).map((row) => row.host.id);
    const allOpen = ids.every((id) => this.expanded.has(id));
    for (const id of ids) { if (allOpen) this.expanded.delete(id); else this.expanded.add(id); }
    this.renderResults();
  }

  private report(): string {
    return formatBatchReport(this.lastCommand, this.lastTimeoutMs, this.startedAt, this.rows.map((row) => ({ host: row.host, status: row.status, result: row.result })));
  }

  private async copyReport(): Promise<void> {
    try { await navigator.clipboard.writeText(this.report()); this.get('[data-copy]').textContent = '已复制'; setTimeout(() => { this.get('[data-copy]').textContent = '复制报告'; }, 1500); }
    catch { this.get('[data-copy]').textContent = '复制失败，请用导出'; }
  }

  private exportReport(): void {
    const blob = new Blob([this.report()], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url;
    link.download = `edgessh-batch-${new Date(this.startedAt).toISOString().replace(/[:.]/g, '-')}.md`;
    this.root.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private history(): string[] {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
      return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
    } catch { return []; }
  }

  private rememberCommand(command: string): void {
    const next = [command, ...this.history().filter((item) => item !== command)].slice(0, HISTORY_MAX);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* 隐私模式下忽略 */ }
    this.renderHistory();
  }

  private renderHistory(): void {
    const items = this.history();
    this.get('[data-history]').hidden = items.length === 0;
    const list = this.get('[data-history-list]'); list.replaceChildren();
    for (const command of items) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'batch-history-item';
      button.title = command; button.textContent = command.length > 48 ? `${command.slice(0, 48)}…` : command;
      button.addEventListener('click', () => { this.get<HTMLTextAreaElement>('[data-command]').value = command; this.updateWarning(); });
      list.append(button);
    }
  }
}

import { api, saveHost, removeHost, refreshHostLocation, hostCredentials, probeHostStats, setHostMeta, touchHost, switchToKeyLogin, type CloudHost, type HostInput } from './cloud-api';
import type { HostGlobe } from './globe';
import type { FilePage } from './file-page';
import type { Snippets } from './snippets';
import { ForwardPage } from './forward-page';
import { createElement, KeyRound, Bot } from 'lucide';
import { Keychain, fillKeychainSelect } from './keychain';
import { AgentCliPage } from './agent-cli-page';
import { countryFlag } from './flags';
import { systemIcon } from './os-icons';
import { testConnection } from './connection-test';
import { describeHostStats } from './host-stats';
import { HOST_VIEWS, matchesHostView, sortForHostView, type HostView } from './host-views';
import { BatchPage } from './batch-page';
import { fillJumpHosts, jumpName } from './jump-host';
import './dashboard.css';

interface DashboardActions {
  files: FilePage;
  snippets: Snippets;
  keychain: Keychain;
  refresh(): Promise<CloudHost[]>;
  connect(host: CloudHost): Promise<void>;
  quickConnect(): void;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

const paletteKey = 'workers-webssh.dashboardPalette';
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
const palettes = [
  { id: 'mint', label: '薄荷黑' },
  { id: 'orange', label: '炭黑橙' },
  { id: 'blue', label: '深海蓝' },
  { id: 'white', label: '浅白橙' },
] as const;
type PaletteId = (typeof palettes)[number]['id'];

const icons = {
  home: '<path d="m3 10 9-7 9 7v10H3Z"/><path d="M9 20v-7h6v7"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M8 6.5h.01M8 17.5h.01M15 6.5h2M15 17.5h2"/>',
  terminal: '<path d="m5 6 6 6-6 6m8 0h6"/>',
  forward: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M7 14h10m-3-3 3 3-3 3"/>',
  snippets: '<path d="M9 3H7a2 2 0 0 0-2 2v4l-2 3 2 3v4a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v4l2 3-2 3v4a2 2 0 0 1-2 2h-2"/>',
  folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 9h18"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 12 3 3 5-6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  note: '<path d="M15 3h6v6"/><path d="M21 3 12 12"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  batch: '<path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
};
function icon(name: keyof typeof icons): string { return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`; }

export class Dashboard {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private group = '';
  /** 快捷视图：全部按分组浏览，其余三个按各自的口径平铺。 */
  private view: HostView = 'all';
  private globe?: HostGlobe;
  private editing?: CloudHost;
  private busy = false;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  /** 正在探测延迟与配置的主机 id，对应卡片显示进行中状态并禁用按钮。 */
  private readonly probing = new Set<string>();
  private returnFocus?: HTMLElement;
  private closePaletteMenu?: () => void;
  private readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;
  private readonly forwarding = new ForwardPage();
  private readonly agentCli = new AgentCliPage();
  private readonly batch = new BatchPage();

  constructor(private readonly actions: DashboardActions) {
    this.root.id = 'dashboard';
    this.root.innerHTML = `
      <header class="home-header">
        <a class="home-brand" href="/" aria-label="EdgeSSH 首页"><span class="brand-chevron">›_</span>Edge<span>SSH</span></a>
        <label class="home-search">${icon('search')}<input id="host-search" type="search" placeholder="搜索主机、分组或 IP 地址" aria-label="搜索主机"><kbd>Ctrl K</kbd></label>
        <button class="home-button primary header-add" data-add>＋ 新建主机</button>
        <div class="home-account">
          <div class="palette-picker">
            <button id="dashboard-theme" type="button" aria-label="切换首页配色" aria-haspopup="menu" aria-expanded="false" aria-controls="dashboard-theme-menu">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
            </button>
            <div id="dashboard-theme-menu" class="palette-menu" role="menu" aria-label="选择首页配色" hidden>
              ${palettes.map(({ id, label }) => `<button type="button" class="palette-option" role="menuitemradio" aria-checked="false" data-palette="${id}"><span class="palette-swatch" aria-hidden="true"></span><span class="palette-name">${label}</span><svg class="palette-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.5 17 19 7.5" /></svg></button>`).join('')}
            </div>
          </div>
          <span class="account-avatar">A</span><span id="account-label">验证身份中</span><a id="account-action" href="/auth/login" title="管理员登录">登录</a></div>
      </header>
      <div class="home-layout">
        <nav class="home-rail" aria-label="主导航">
          <button class="rail-item selected" id="rail-overview" aria-current="page">${icon('home')}<span>总览</span></button>
          <button class="rail-item" id="rail-files">${icon('folder')}<span>文件管理</span></button>
          <button class="rail-item" id="rail-snippets">${icon('snippets')}<span>代码片段</span></button>
          <button class="rail-item" id="rail-keychain"><span>密钥链</span></button>
          <button class="rail-item" id="rail-forward">${icon('forward')}<span>端口转发</span></button>
          <button class="rail-item" id="rail-batch">${icon('batch')}<span>批量执行</span></button>
          <button class="rail-item" id="rail-agent-cli"><span>Agent CLI</span></button>
          <button class="rail-item" id="quick-connect">${icon('terminal')}<span>快速连接</span></button>
          <span class="rail-security" title="管理员身份认证">${icon('shield')}<span id="auth-provider-label">身份<br>保护</span></span>
        </nav>
        <main class="home-content">
          <div id="home-notice" class="home-notice" role="status" hidden></div>
          <div class="home-main-grid">
            <section class="hosts-pane" aria-labelledby="hosts-heading">
              <div class="home-section-heading"><div><p class="home-eyebrow">YOUR INFRASTRUCTURE</p><h1 id="hosts-heading">我的主机</h1><p>安全保存，随处连接。</p></div><button class="home-button" data-add>＋ 添加主机</button></div>
              <div class="host-filters" id="host-filters" aria-label="按分组筛选"></div>
              <div id="host-list" class="host-list" aria-live="polite"><p class="home-empty">正在从云端加载主机…</p></div>
              <div class="host-list-footer"><span id="host-total">0 台主机</span><span class="host-list-actions"><button class="home-text-button" id="probe-hosts" title="逐台测量延迟并采集核数、内存与根分区用量">刷新延迟与配置 ↻</button><button class="home-text-button" id="refresh-hosts">刷新列表 ↻</button></span></div>
            </section>
            <section class="globe-pane" aria-labelledby="globe-heading">
              <div class="globe-heading"><p class="home-eyebrow">A SMALLER WORLD</p><h2 id="globe-heading">散布全球，<br><span>就在手边。</span></h2><p>点击国旗，即刻连接。</p></div>
              <div class="host-globe" id="host-globe" aria-label="主机地理分布，可拖动旋转；也可使用主机列表连接"></div>
              <div class="globe-meta"><span id="region-count">0 个地区</span><button id="pause-globe" class="home-text-button" aria-pressed="false">暂停旋转</button></div>
              <p class="globe-caption">城市级近似定位 · 位置不代表在线状态</p>
            </section>
          </div>
          <section class="home-bottom" aria-label="存储与连接信息">
            <div class="storage-note">${icon('shield')}<div><strong>凭据留在你的加密保险箱</strong><p>管理员认证 · D1 加密存储 · 密钥仅在 Worker</p></div><span class="storage-tag">AES-256-GCM</span></div>
            <button class="quick-card" id="bottom-quick">${icon('terminal')}<span><strong>临时连接</strong><small>打开完整 SSH 工作台</small></span><span>↗</span></button>
          </section>
          <footer class="home-footer"><span>EdgeSSH / Private workspace</span><span>首次保存时查询公网 IP 位置，失败时仍可连接。</span><a href="https://mappojs.com/" target="_blank" rel="noopener noreferrer">地图数据与灵感来自 Mappo.js</a></footer>
        </main>
      </div>
      <dialog id="host-editor-dialog" class="host-dialog" aria-labelledby="host-dialog-title">
        <form id="cloud-host-form" autocomplete="off">
          <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED HOST</p><h2 id="host-dialog-title">添加主机</h2></div><button type="button" class="home-button close-dialog" aria-label="关闭">×</button></div>
          <p class="dialog-intro">保存到你的云端主机库，不会写入浏览器本地存储。</p>
          <div class="host-form-grid">
            <label>名称<input name="name" maxlength="80" placeholder="例如：Tokyo VPS" required></label>
            <label>分组<input name="group" maxlength="40" value="个人" list="host-groups"><datalist id="host-groups"></datalist></label>
            <label class="wide">主机地址<input name="host" maxlength="253" placeholder="IP 地址或域名" required spellcheck="false"></label>
            <label>SSH 用户名<input name="username" value="root" maxlength="128" required spellcheck="false"></label>
            <label>端口<input name="port" type="number" min="1" max="65535" value="22" required></label>
            <label class="wide">跳板机（ProxyJump）<select name="jumpHostId"></select></label>
            <label class="wide">认证方式<select name="authMethod"><option value="password">密码</option><option value="publickey">上传 / 填写私钥</option><option value="keychain">密钥链</option></select></label>
            <label class="wide" id="cloud-password-field">密码<input name="password" type="password" maxlength="4096" autocomplete="new-password"><small class="credential-help">密码会由 Worker 加密后保存。</small></label>
            <label class="wide" id="cloud-key-field" hidden>私钥<textarea name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea><small class="credential-help">OpenSSH 新格式私钥；若设了口令，请在下方填写。</small></label>
            <label class="wide" id="cloud-key-file-field" hidden>私钥文件<input name="privateKeyFile" type="file" accept=".pem,.key,.openssh,text/plain"></label>
            <label class="wide" id="cloud-keychain-field" hidden>已有密钥<select name="keychainId"><option value="">选择密钥</option></select></label>
            <label class="wide" id="cloud-key-passphrase-field" hidden>私钥口令<input name="keyPassphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help">私钥带口令时填写，与凭据一起加密保存；未加密则留空。</small></label>
            <div class="wide host-keyswitch" id="host-keyswitch" hidden><button class="home-button" type="button" id="switch-key-login">切换为密钥登录…</button>
              <small class="key-login-hint">自动把公钥放到服务器；用新密钥验证能登录后，把这台主机改成密钥登录并删除保存的密码。</small></div>
            <label class="wide">备注<textarea name="note" rows="2" maxlength="1000" placeholder="可选，例如用途、负责人、注意事项。会显示在主机卡片上，也能被搜索到。"></textarea></label>
          </div>
          <details class="host-advanced"><summary>高级设置</summary><div class="host-form-grid">
            <label class="wide">主机指纹<input name="fingerprint" placeholder="SHA256:…，首次连接时确认" maxlength="128"></label>
            <label class="wide">初始命令<input name="initialCommand" maxlength="4096" placeholder="可选"></label>
            <label>终端类型<input name="termType" value="xterm-256color" maxlength="64" required></label>
            <label>编码<select name="encoding"><option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option><option value="big5">Big5</option></select></label>
          </div></details>
          <p class="host-form-disclosure">首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。</p>
          <p id="host-form-error" class="host-form-error" role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button close-dialog" type="button">取消</button><button class="home-button" id="test-cloud-host" type="button">测试连接</button><button class="home-button primary" id="save-cloud-host" type="submit">加密保存</button></div>
        </form>
      </dialog>
      <dialog id="key-login-dialog" class="host-dialog key-login-dialog" aria-labelledby="key-login-title">
        <form method="dialog" id="key-login-form">
          <div class="dialog-heading"><div><p class="home-eyebrow">KEY LOGIN</p><h2 id="key-login-title">切换为密钥登录</h2></div>
            <button type="button" class="home-button" data-key-close aria-label="关闭">×</button></div>
          <p class="dialog-intro" data-key-host></p>
          <ol class="key-login-steps"><li>新生成一把 Ed25519 密钥（也可以选密钥链里已有的）</li><li>用当前保存的凭据登录，把公钥写入服务器的 <code>~/.ssh/authorized_keys</code></li>
            <li>用新密钥实际登录一次</li><li>验证通过后，把这台主机改成密钥登录并删除保存的密码；任何一步失败都不改动主机</li></ol>
          <div class="host-form-grid">
            <label class="wide">密钥<select data-key-mode aria-label="使用哪把密钥"><option value="new">新生成一把密钥（推荐，仅用于这台主机）</option><option value="existing">使用密钥链里已有的密钥</option></select></label>
            <label class="wide" data-key-existing hidden>已有密钥<select data-key-existing-key></select></label>
            <label class="wide key-login-toggle"><span><input type="checkbox" data-key-disable-password> 同时关闭这台服务器的密码登录</span>
              <small class="key-login-hint">默认不关。需要 root 或免密 sudo。执行前会逐项验证：新密钥仍能登录、密码确实被拒；任何一项不过都会还原，并有 3 分钟后自动恢复的保险。服务器上的账号密码本身不会被改，sudo 仍可能要用它。</small></label>
          </div>
          <p class="host-form-error" data-key-result role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button" type="button" data-key-close data-key-cancel>取消</button>
            <button class="home-button primary" type="submit" data-key-start>开始切换</button></div>
        </form>
      </dialog>`;
    this.setupPalette();
    document.body.prepend(this.root);
    this.get('.home-layout').append(this.actions.files.root);
    this.get('.home-layout').append(this.actions.snippets.page);
    this.get('.home-layout').append(this.forwarding.root);
    this.get('.home-layout').append(this.batch.root);
    this.get('.home-layout').append(this.actions.keychain.root);
    this.get('.home-layout').append(this.agentCli.root);
    this.get('#rail-keychain').prepend(createElement(KeyRound));
    this.get('#rail-agent-cli').prepend(createElement(Bot));
    this.actions.keychain.addEventListener('change', () => fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys));
    this.dialog = this.get<HTMLDialogElement>('#host-editor-dialog');
    this.form = this.get<HTMLFormElement>('#cloud-host-form');
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : '退出失败，请重试。'); }
    });
    window.addEventListener('auth-required', () => this.signedOut());
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.openEditor()));
    this.root.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => this.closeEditor()));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => { this.form.reset(); this.editing = undefined; this.returnFocus?.focus(); });
    this.get('#host-search').addEventListener('input', () => this.renderList());
    this.get('#refresh-hosts').addEventListener('click', () => void this.refresh());
    this.get('#probe-hosts').addEventListener('click', () => void this.probeAll());
    this.get('#rail-overview').addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!this.isHome && !(await this.actions.leaveWorkspace())) return;
      this.show();
    });
    this.get('#rail-files').addEventListener('click', () => this.showFiles());
    this.get('#rail-snippets').addEventListener('click', () => this.showSnippets());
    this.get('#rail-keychain').addEventListener('click', () => this.showKeychain());
    this.get('#rail-forward').addEventListener('click', () => this.showForwarding());
    this.get('#rail-batch').addEventListener('click', () => this.showBatch());
    this.get('#rail-agent-cli').addEventListener('click', () => this.showAgentCli());
    for (const id of ['#quick-connect', '#bottom-quick']) this.get(id).addEventListener('click', async () => {
      if (this.busy || !this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.openWorkspace(); this.actions.quickConnect();
    });
    this.field('authMethod').addEventListener('change', () => this.updateCredentialFields());
    this.field('jumpHostId').addEventListener('change', () => {
      this.field('fingerprint').value = '';
      this.updateRouteNotice();
    });
    this.field('privateKeyFile').addEventListener('change', async () => {
      const input = this.field('privateKeyFile') as HTMLInputElement;
      const file = input.files?.[0]; input.setCustomValidity(''); if (!file) return;
      input.setCustomValidity('正在读取私钥文件。');
      try {
        if (file.size > 65536) throw new Error('私钥文件不能超过 64 KiB。');
        const text = await file.text();
        if (this.dialog.open && input.files?.[0] === file) { this.field('privateKey').value = text; input.setCustomValidity(''); }
      } catch (error) {
        if (input.files?.[0] !== file) return;
        input.setCustomValidity('私钥文件读取失败，请重新选择。');
        this.get('#host-form-error').textContent = error instanceof Error ? error.message : '私钥读取失败。'; this.get('#host-form-error').hidden = false;
      }
    });
    this.get('#test-cloud-host').addEventListener('click', () => void this.test());
    this.get('#switch-key-login').addEventListener('click', () => this.openKeyLogin());
    this.get('[data-key-mode]').addEventListener('change', () => { this.get('[data-key-existing]').hidden = (this.get('[data-key-mode]') as HTMLSelectElement).value !== 'existing'; });
    this.get('#key-login-form').addEventListener('submit', (event) => { event.preventDefault(); void this.runKeyLogin(); });
    this.root.querySelectorAll<HTMLButtonElement>('[data-key-close]').forEach((button) => { if (!button.disabled) button.addEventListener('click', () => { if (!this.keyLoginBusy) this.get<HTMLDialogElement>('#key-login-dialog').close(); }); });
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
    const rotationButton = this.get('#pause-globe');
    rotationButton.addEventListener('click', () => {
      // 初始和继续都遵循系统偏好，只有明确选择强制旋转后才忽略减少动画设置。
      this.rotation = this.rotation === 'paused' ? 'resumed'
        : this.rotation === 'resumed' ? 'forced' : 'paused';
      rotationButton.setAttribute('aria-pressed', String(this.paused));
      rotationButton.textContent = this.paused ? '继续旋转'
        : this.rotation === 'resumed' ? '强制旋转' : '暂停旋转';
      this.updateGlobeRotation();
    });
    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && this.isHome && !this.dialog.open) {
        event.preventDefault(); this.get<HTMLInputElement>('#host-search').focus();
      }
    });
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.textContent = '← 主机总览'; back.type = 'button';
    back.addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.show(); void this.refresh();
    });
    document.querySelector('#app .topbar-actions')!.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.textContent = '文件管理'; files.type = 'button';
    files.addEventListener('click', () => this.showFiles());
    document.querySelector('#app .topbar-actions')!.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.textContent = '端口转发'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => this.showForwarding());
    document.querySelector('#app .topbar-actions')!.append(forwarding);
    this.show();
  }

  private updateGlobeRotation(): void {
    this.globe?.setActive(this.isHome && !this.paused, this.rotation === 'forced');
  }

  private setupPalette(): void {
    // 首次进入时匹配终端明暗，用户主动选择过首页配色后则各自独立。
    let current: PaletteId = document.documentElement.dataset.theme === 'light' ? 'white' : 'mint';
    try {
      const saved = localStorage.getItem(paletteKey);
      const matched = palettes.find(item => item.id === saved);
      if (matched) current = matched.id;
    } catch { /* 禁用存储时沿用终端明暗。 */ }

    const picker = this.get('.palette-picker');
    const trigger = this.get<HTMLButtonElement>('#dashboard-theme');
    const menu = this.get('#dashboard-theme-menu');
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('.palette-option'));

    const apply = (next: PaletteId) => {
      current = next;
      document.body.dataset.dashboardPalette = current;
      for (const option of options) {
        option.setAttribute('aria-checked', String(option.dataset.palette === current));
      }
      this.globe?.refreshColors();
    };
    const close = (restoreFocus = false) => {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    };
    const open = (focusTarget?: HTMLButtonElement) => {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      if (focusTarget) focusTarget.focus();
    };
    const activeOption = () => options.find(option => option.dataset.palette === current) ?? options[0];

    this.closePaletteMenu = () => close();
    apply(current);

    trigger.addEventListener('click', (event) => {
      if (!menu.hidden) { close(); return; }
      // 键盘触发（detail === 0）时自动聚焦当前配色项，便于继续用方向键切换。
      open(event.detail === 0 ? activeOption() : undefined);
    });
    menu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLButtonElement>('.palette-option');
      const next = option?.dataset.palette as PaletteId | undefined;
      if (!next) return;
      apply(next);
      try { localStorage.setItem(paletteKey, next); } catch { /* 无法持久化时仍保留本页配色。 */ }
      close(true);
    });
    // 统一在容器层处理菜单键盘事件，避免触发按钮与容器重复消费同一次按键。
    picker.addEventListener('keydown', (event) => {
      if (menu.hidden) {
        if (event.target === trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          open(event.key === 'ArrowUp' ? options[options.length - 1] : activeOption());
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'Tab') { close(); return; }
      const focusedIndex = options.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const base = focusedIndex >= 0 ? focusedIndex : options.indexOf(activeOption());
        options[(base + delta + options.length) % options.length].focus();
      } else if (focusedIndex >= 0 && event.key === 'Home') {
        event.preventDefault();
        options[0].focus();
      } else if (focusedIndex >= 0 && event.key === 'End') {
        event.preventDefault();
        options[options.length - 1].focus();
      }
    });
    // 点击选择器外部时收起菜单，避免遮挡页面内容。
    document.addEventListener('pointerdown', (event) => {
      if (!menu.hidden && !picker.contains(event.target as Node)) close();
    });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private field(name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  }

  async start(): Promise<void> {
    try {
      const { account, provider } = await api<{ account: { username: string }; provider: string }>('/api/auth/me');
      this.authenticated = true;
      this.get('#account-label').textContent = account.username;
      this.get('.account-avatar').textContent = account.username.slice(0, 1).toUpperCase();
      this.get('#auth-provider-label').textContent = provider === 'github' ? 'GitHub' : 'Access';
      this.agentCli.setProvider(provider);
      const action = this.get<HTMLAnchorElement>('#account-action');
      action.textContent = '退出'; action.title = '退出登录'; action.href = '/api/auth/logout';
      await this.refresh();
    } catch (error) {
      this.signedOut();
      this.notice(error instanceof Error ? error.message : '无法验证管理员身份。');
    }
    try {
      const { HostGlobe } = await import('./globe');
      this.globe = new HostGlobe(this.get('#host-globe'), (host) => void this.connectHost(host));
      this.globe.setHosts(this.hosts);
      this.updateGlobeRotation();
    } catch { this.get('#host-globe').textContent = '地图暂不可用，请从主机列表连接。'; }
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.actions.files.setHosts(hosts);
    this.forwarding.setHosts(hosts);
    this.batch.setHosts(hosts);
    if (this.group && !hosts.some((host) => host.group === this.group)) this.group = '';
    this.renderFilters(); this.renderList();
    this.globe?.setHosts(hosts);
    this.get('#region-count').textContent = `${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} 个国家 / 地区`;
    this.get('#host-total').textContent = `${hosts.length} 台主机 · ${hosts.filter((host) => !host.location).length} 台位置未知`;
  }

  async refresh(): Promise<void> {
    const button = this.get<HTMLButtonElement>('#refresh-hosts');
    button.disabled = true;
    try { this.setHosts(await this.actions.refresh()); this.get('#home-notice').hidden = true; }
    catch (error) { this.notice(error instanceof Error ? error.message : '主机加载失败，请重试。'); }
    finally { button.disabled = false; }
  }

  show(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.batch.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = true; this.root.hidden = false;
    this.get('.home-content').hidden = false;
    this.selectNavigation('rail-overview');
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'dashboard';
    this.globe?.refreshColors();
    this.updateGlobeRotation();
  }

  openWorkspace(): void {
    this.closePaletteMenu?.();
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.batch.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    document.body.dataset.view = 'workspace';
    this.globe?.setActive(false);
    window.dispatchEvent(new Event('resize'));
    this.actions.snippets.load();
  }

  showFiles(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.batch.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'files';
    this.selectNavigation('rail-files');
    this.globe?.setActive(false);
    this.actions.files.show();
  }

  showSnippets(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.batch.hide();
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.actions.files.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'snippets';
    this.selectNavigation('rail-snippets');
    this.globe?.setActive(false);
    this.actions.snippets.show();
  }

  showForwarding(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.batch.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'forward';
    this.selectNavigation('rail-forward');
    this.globe?.setActive(false);
    this.forwarding.show();
  }

  showBatch(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.forwarding.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'batch'; this.selectNavigation('rail-batch');
    this.get('#rail-batch').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.batch.show();
  }

  showKeychain(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide(); this.actions.keychain.hide(); this.batch.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'keychain'; this.selectNavigation('rail-keychain');
    this.get('#rail-keychain').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.actions.keychain.show();
  }

  showAgentCli(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide(); this.actions.keychain.hide(); this.batch.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'agent-cli'; this.selectNavigation('rail-agent-cli');
    this.get('#rail-agent-cli').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.agentCli.show();
  }

  private selectNavigation(id: string): void {
    this.root.querySelectorAll<HTMLElement>('.rail-item').forEach((button) => {
      button.classList.toggle('selected', button.id === id);
      if (button.id === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  private notice(message: string): void {
    const notice = this.get('#home-notice'); notice.textContent = message; notice.hidden = false;
  }

  private signedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    void this.actions.leaveWorkspace(true);
    this.actions.snippets.clear();
    this.actions.keychain.clear();
    this.authenticated = false;
    this.get('#account-label').textContent = '未登录';
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.href = '/auth/login'; action.textContent = '登录'; action.title = '管理员登录';
    this.setHosts([]);
    this.get('#host-list').textContent = '请点击右上角「登录」验证管理员身份。';
    this.root.querySelectorAll<HTMLButtonElement>('[data-add], #quick-connect, #bottom-quick, #rail-snippets, #rail-keychain').forEach((button) => { button.disabled = true; });
    this.show();
  }

  private renderFilters(): void {
    const root = this.get('#host-filters'); root.replaceChildren();
    const views = document.createElement('span'); views.className = 'host-views';
    views.setAttribute('role', 'group'); views.setAttribute('aria-label', '快捷视图');
    for (const view of HOST_VIEWS) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = `host-view${this.view === view.id ? ' active' : ''}`;
      button.setAttribute('aria-pressed', String(this.view === view.id));
      button.title = view.hint; button.textContent = view.label;
      button.addEventListener('click', () => { this.view = view.id; this.renderFilters(); this.renderList(); });
      views.append(button);
    }
    root.append(views);
    // 收藏、最近、常用各自平铺，不再叠加分组筛选。
    if (this.view !== 'all') return;
    for (const group of ['', ...new Set(this.hosts.map((host) => host.group))]) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.group === group ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.group === group));
      button.textContent = `${group || '全部主机'}  ${group ? this.hosts.filter((host) => host.group === group).length : this.hosts.length}`;
      button.addEventListener('click', () => { this.group = group; this.renderFilters(); this.renderList(); });
      root.append(button);
    }
  }

  private renderList(): void {
    const query = this.get<HTMLInputElement>('#host-search').value.trim().toLowerCase();
    const now = Date.now();
    const quick = this.view !== 'all';
    const inView = this.hosts.filter((host) => matchesHostView(host, this.view, now)
      && (quick || !this.group || host.group === this.group)
      && [host.name, host.host, host.username, host.group, host.note ?? '', host.location?.city ?? ''].join(' ').toLowerCase().includes(query));
    const hosts = sortForHostView(inView, this.view, now);
    const list = this.get('#host-list'); list.replaceChildren();
    if (!hosts.length) {
      const empty = document.createElement('div'); empty.className = 'home-empty';
      empty.innerHTML = `${icon('server')}<strong></strong><p></p>`;
      const view = HOST_VIEWS.find((item) => item.id === this.view)!;
      empty.querySelector('strong')!.textContent = this.hosts.length ? (quick && !query ? view.empty : '没有匹配的主机') : '从你的第一台服务器开始';
      empty.querySelector('p')!.textContent = this.hosts.length ? (quick && !query ? view.hint : '试试其他名称、分组、IP 地址或备注。') : '添加主机后，它会出现在列表与地球上。';
      list.append(empty); return;
    }
    // 快捷视图平铺；「全部」按分组分段并带分组标题。
    const sections: Array<[string, CloudHost[]]> = quick
      ? [['', hosts]]
      : [...new Set(hosts.map((host) => host.group))].map((group) => [group, hosts.filter((host) => host.group === group)]);
    for (const [group, items] of sections) {
      if (group) {
        const heading = document.createElement('h3'); heading.className = 'host-group-heading';
        heading.textContent = `${group} · ${items.length}`; list.append(heading);
      }
      for (const host of items) {
        const row = document.createElement('article'); row.className = 'host-row';
        const symbol = document.createElement('span'); symbol.className = 'host-symbol';
        symbol.innerHTML = systemIcon(host.system, icon('server'));
        const systemLabel = host.system
          ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' · ')
          : '连接主机后自动探测操作系统';
        symbol.title = systemLabel;
        symbol.setAttribute('role', 'img');
        symbol.setAttribute('aria-label', systemLabel);
        const copy = document.createElement('div'); copy.className = 'host-copy';
        const title = document.createElement('div'); title.className = 'host-title';
        const name = document.createElement('strong'); name.textContent = host.name;
        const favorite = document.createElement('button'); favorite.type = 'button';
        favorite.className = `host-favorite${host.favorite ? ' active' : ''}`;
        favorite.innerHTML = icon('star');
        favorite.setAttribute('aria-pressed', String(host.favorite === true));
        favorite.setAttribute('aria-label', `${host.favorite ? '取消收藏' : '收藏'} ${host.name}`);
        favorite.title = host.favorite ? '取消收藏' : '收藏';
        favorite.addEventListener('click', () => void this.toggleFavorite(host, favorite));
        title.append(name, favorite);
        if (host.passwordLoginDisabledAt) {
          const badge = document.createElement('span'); badge.className = 'host-badge';
          badge.textContent = '密码登录已关';
          badge.title = `服务器已禁止 SSH 密码登录（${new Date(host.passwordLoginDisabledAt).toLocaleString('zh-CN', { hour12: false })}），只能用密钥登录。`;
          title.append(badge);
        }
        const address = document.createElement('span'); address.textContent = `${host.username}@${host.host}:${host.port}`; address.title = address.textContent;
        copy.append(title, address);
        if (host.note) {
          const note = document.createElement('span'); note.className = 'host-note'; note.textContent = host.note; note.title = host.note;
          copy.append(note);
        }
        const location = document.createElement('span'); location.className = 'host-location';
        const locationText = document.createElement('span'); locationText.className = 'host-location-text';
        if (host.jumpHostId) {
          locationText.textContent = '经 ' + jumpName(this.hosts, host.jumpHostId);
          location.title = locationText.textContent;
          location.append(locationText);
        } else if (host.location) {
          const place = host.location.city || host.location.region || host.location.country;
          locationText.textContent = place;
          location.title = [place, host.location.region, host.location.ip].filter(Boolean).join(' · ');
          location.append(countryFlag(host.location.countryCode), locationText);
        } else {
          location.classList.add('unknown');
          locationText.textContent = '位置未知';
          location.append(locationText);
        }
        const relocate = document.createElement('button'); relocate.type = 'button'; relocate.className = 'host-location-refresh';
        relocate.innerHTML = icon('refresh'); relocate.title = '重新获取公网 IP 与位置';
        relocate.setAttribute('aria-label', `重新获取 ${host.name} 的公网 IP 与位置`);
        relocate.addEventListener('click', () => void this.refreshLocation(host, relocate));
        if (!host.jumpHostId) location.append(relocate);
        const connect = document.createElement('button'); connect.className = 'home-button connect-host'; connect.textContent = '连接'; connect.type = 'button';
        connect.addEventListener('click', () => void this.connectHost(host));
        const edit = document.createElement('button'); edit.className = 'host-row-action'; edit.textContent = '编辑'; edit.type = 'button'; edit.setAttribute('aria-label', `编辑 ${host.name}`);
        edit.addEventListener('click', () => this.openEditor(host));
        const remove = document.createElement('button'); remove.className = 'host-row-action delete'; remove.textContent = '×'; remove.type = 'button'; remove.setAttribute('aria-label', `删除 ${host.name}`);
        remove.addEventListener('click', async () => {
          if (!confirm(`删除主机「${host.name}」及保存的凭据？此操作不会删除服务器。`)) return;
          remove.disabled = true;
          try { await removeHost(host.id); await this.refresh(); }
          catch (error) { this.notice(error instanceof Error ? error.message : '删除失败。'); remove.disabled = false; }
        });
        row.append(symbol, copy, this.statsElement(host), location, connect, edit, remove); list.append(row);
      }
    }
  }

  /** 卡片上的延迟与配置一行：没有数据时给出占位文字，探测中显示进行状态。 */
  private statsElement(host: CloudHost): HTMLElement {
    const stats = document.createElement('div');
    stats.className = 'host-stats';
    const loading = this.probing.has(host.id);
    const segments = loading ? [] : describeHostStats(host.stats);
    if (loading) {
      const item = document.createElement('span'); item.className = 'host-stat is-loading';
      item.textContent = '正在测量延迟并采集配置…';
      stats.append(item);
    } else if (!segments.length) {
      const item = document.createElement('span'); item.className = 'host-stat is-empty';
      item.textContent = '尚未测量延迟与配置';
      stats.append(item);
    }
    for (const segment of segments) {
      const item = document.createElement('span'); item.className = 'host-stat';
      item.dataset.kind = segment.kind;
      if (segment.tone) item.dataset.tone = segment.tone;
      if (segment.title) item.title = segment.title;
      item.textContent = segment.text;
      if (segment.kind === 'disk' && segment.percent !== undefined) {
        const meter = document.createElement('span'); meter.className = 'host-disk-meter';
        meter.dataset.level = segment.percent >= 90 ? 'high' : 'normal';
        const fill = document.createElement('span'); fill.style.width = `${Math.min(100, Math.max(0, segment.percent))}%`;
        meter.append(fill); item.append(meter);
      }
      stats.append(item);
    }
    const refresh = document.createElement('button'); refresh.type = 'button'; refresh.className = 'host-stats-refresh';
    refresh.innerHTML = icon('refresh'); refresh.title = '重新测量延迟并采集配置';
    refresh.setAttribute('aria-label', `刷新 ${host.name} 的延迟与配置`);
    refresh.disabled = loading;
    refresh.addEventListener('click', () => void this.probeHost(host.id));
    stats.append(refresh);
    return stats;
  }

  private async probeHost(id: string): Promise<void> {
    if (this.probing.has(id)) return;
    const host = this.hosts.find((item) => item.id === id);
    if (!host) return;
    this.probing.add(id); this.renderList();
    try {
      const updated = await probeHostStats(id);
      // 正常情况下服务端总会返回更新后的主机；形状不对时保留现有数据，不让一条坏响应清掉卡片。
      if (updated?.id !== id) return;
      this.setHosts(this.hosts.map((item) => item.id === id ? updated : item));
      // 连得上但只拿到部分数据时原因直接显示在卡片上；完全连不上才额外提示。
      if (updated.stats?.error && updated.stats.latencyMs === null) this.notice(`${host.name}：${updated.stats.error}`);
    } catch (error) {
      this.notice(`${host.name}：无法获取延迟与配置，${error instanceof Error ? error.message : '请稍后重试。'}`);
    } finally {
      this.probing.delete(id); this.renderList();
    }
  }

  /** 逐台刷新全部主机；并发压到两台，避免同时向大量服务器发起登录。 */
  private async probeAll(): Promise<void> {
    const button = this.get<HTMLButtonElement>('#probe-hosts');
    if (button.disabled) return;
    button.disabled = true;
    const queue = this.hosts.map((host) => host.id);
    const worker = async (): Promise<void> => {
      while (queue.length) await this.probeHost(queue.shift()!);
    };
    try { await Promise.all([worker(), worker()]); }
    finally { button.disabled = false; }
  }

  private async refreshLocation(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    this.notice(`正在重新获取 ${host.name} 的公网 IP 与位置…`);
    try {
      const updated = await refreshHostLocation(host.id);
      this.setHosts(this.hosts.map((item) => item.id === updated.id ? updated : item));
      if (updated.location) {
        const place = updated.location.city || updated.location.region || updated.location.country;
        this.notice(`已定位 ${host.name}：${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`);
      } else this.notice(`仍无法获取 ${host.name} 的公网 IP 位置，请检查主机地址或稍后重试。`);
    } catch (error) {
      this.notice(error instanceof Error ? error.message : '重新定位失败，请稍后重试。');
      button.disabled = false;
    }
  }

  private async connectHost(host: CloudHost): Promise<void> {
    if (this.busy) return;
    this.busy = true; this.root.setAttribute('aria-busy', 'true');
    this.notice(`正在读取 ${host.name} 的连接凭据…`);
    // 上报一次连接，供「最近」「常用」视图使用；失败不影响连接。
    void this.touch(host);
    try { await this.actions.connect(host); this.openWorkspace(); this.get('#home-notice').hidden = true; }
    catch (error) { this.notice(error instanceof Error ? error.message : '连接准备失败。'); }
    finally { this.busy = false; this.root.removeAttribute('aria-busy'); }
  }

  private async toggleFavorite(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      const updated = await setHostMeta(host.id, { favorite: !host.favorite });
      if (updated.id === host.id) this.setHosts(this.hosts.map((item) => item.id === host.id ? updated : item));
    } catch (error) {
      this.notice(error instanceof Error ? error.message : '收藏状态保存失败。');
      button.disabled = false;
    }
  }

  private async touch(host: CloudHost): Promise<void> {
    try {
      const updated = await touchHost(host.id);
      // 回到总览时再反映即可，这里不重绘列表，避免打断正在建立的连接。
      if (updated.id === host.id) this.hosts = this.hosts.map((item) => item.id === host.id ? updated : item);
    } catch { /* 连接记录只是辅助视图，上报失败静默忽略 */ }
  }

  private openEditor(host?: CloudHost): void {
    if (this.busy) return;
    this.returnFocus = document.activeElement as HTMLElement;
    this.editing = host; this.form.reset();
    (this.field('privateKeyFile') as HTMLInputElement).setCustomValidity('');
    this.get('#host-dialog-title').textContent = host ? '编辑主机' : '添加主机';
    for (const name of ['name', 'group', 'host', 'port', 'username', 'authMethod', 'fingerprint', 'initialCommand', 'termType', 'encoding'] as const) {
      if (host) this.field(name).value = String(host[name]);
    }
    this.field('note').value = host?.note ?? '';
    if (host?.keychainId) this.field('authMethod').value = 'keychain';
    fillJumpHosts(this.field('jumpHostId') as HTMLSelectElement, this.hosts, host?.jumpHostId, host?.id);
    this.updateRouteNotice();
    fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys, host?.keychainId ?? '');
    this.root.querySelectorAll('.credential-help').forEach((node) => { node.textContent = host ? '留空保留已保存的凭据；切换认证方式时需填写新凭据。' : '凭据仅由 Worker 加密后存入 D1。'; });
    const groups = this.get('#host-groups'); groups.replaceChildren();
    for (const group of new Set(this.hosts.map((item) => item.group))) {
      const option = document.createElement('option'); option.value = group; groups.append(option);
    }
    this.get('#host-form-error').hidden = true;
    // 已经在用密钥链的主机没有必要再切换；没保存凭据的主机没法自己把公钥放上去，也不显示。
    this.get('#host-keyswitch').hidden = !host || host.keychainId !== undefined || !host.hasCredential;
    this.updateCredentialFields(); this.dialog.showModal(); this.field('name').focus();
  }

  private closeEditor(): void { if (!this.busy) this.dialog.close(); }

  private keyLoginHost?: CloudHost;
  private keyLoginBusy = false;

  /** 打开「切换为密钥登录」确认框。编辑框保持打开：切换失败时服务器上的主机资料不会变。 */
  private openKeyLogin(): void {
    const host = this.editing;
    if (!host || this.keyLoginBusy) return;
    this.keyLoginHost = host;
    this.get('[data-key-host]').textContent = `主机「${host.name}」（${host.username}@${host.host}:${host.port}）`;
    this.get<HTMLSelectElement>('[data-key-mode]').value = 'new';
    this.get('[data-key-existing]').hidden = true;
    (this.get('[data-key-disable-password]') as HTMLInputElement).checked = false;
    const result = this.get<HTMLElement>('[data-key-result]');
    result.hidden = true; result.textContent = ''; result.classList.remove('is-success');
    const start = this.get<HTMLButtonElement>('[data-key-start]');
    start.hidden = false; start.disabled = false; start.textContent = '开始切换';
    this.get<HTMLButtonElement>('[data-key-cancel]').textContent = '取消';
    this.fillKeyLoginKeys();
    void this.actions.keychain.load().then(() => this.fillKeyLoginKeys()).catch(() => undefined);
    this.get<HTMLDialogElement>('#key-login-dialog').showModal();
  }

  private fillKeyLoginKeys(): void {
    fillKeychainSelect(this.get<HTMLSelectElement>('[data-key-existing-key]'), this.actions.keychain.keys, '');
  }

  private async runKeyLogin(): Promise<void> {
    const host = this.keyLoginHost;
    if (!host || this.keyLoginBusy) return;
    const mode = this.get<HTMLSelectElement>('[data-key-mode]').value;
    const keychainId = this.get<HTMLSelectElement>('[data-key-existing-key]').value;
    const result = this.get<HTMLElement>('[data-key-result]');
    if (mode === 'existing' && !keychainId) { result.hidden = false; result.textContent = '请选择一把已有的密钥。'; return; }
    const disablePasswordLogin = (this.get('[data-key-disable-password]') as HTMLInputElement).checked;
    this.keyLoginBusy = true;
    const start = this.get<HTMLButtonElement>('[data-key-start]');
    const cancel = this.get<HTMLButtonElement>('[data-key-cancel]');
    start.disabled = true; start.textContent = '正在切换…'; cancel.disabled = true;
    result.hidden = false; result.classList.remove('is-success');
    result.textContent = disablePasswordLogin ? '正在执行：生成密钥 → 部署公钥 → 验证登录 → 关闭密码登录 → 逐项验证…' : '正在执行：生成密钥 → 部署公钥 → 验证登录…';
    const again = (): void => { start.disabled = false; start.textContent = '重试'; };
    try {
      const report = await switchToKeyLogin(host.id, { ...(mode === 'existing' ? { keychainId } : {}), disablePasswordLogin });
      if (!report.switched) {
        result.textContent = report.error ?? '切换没有完成，主机未改动。';
        again();
        return;
      }
      result.classList.add('is-success');
      result.textContent = `已切换为密钥登录${report.key ? `（密钥「${report.key.name}」）` : ''}，保存的密码已删除。${report.passwordLoginDisabled ? '这台服务器的密码登录已关闭。' : '这台服务器仍允许密码登录。'}`;
      start.hidden = true; cancel.textContent = '完成';
      // 服务器上的记录已经变了：关掉还拿着旧资料的编辑框，免得之后「保存」把旧资料写回去；再刷新列表和密钥链。
      this.editing = undefined;
      if (this.dialog.open) this.dialog.close();
      this.setHosts(this.hosts.map((item) => item.id === host.id ? report.host : item));
      void this.actions.keychain.load();
    } catch (error) {
      result.textContent = error instanceof Error ? error.message : '切换失败，请稍后重试。';
      again();
    } finally {
      this.keyLoginBusy = false;
      cancel.disabled = false;
    }
  }

  private updateRouteNotice(): void {
    this.get('.host-form-disclosure').textContent = this.field('jumpHostId').value
      ? '目标可填写内网 IP 或域名。由跳板机解析，不查询目标的公网位置。'
      : '直连会查询公网 IP 和位置。要使用跳板，请先直连跳板机并核对、记住指纹。';
  }
  private updateCredentialFields(): void {
    const method = this.field('authMethod').value;
    this.get('#cloud-password-field').hidden = method !== 'password';
    this.get('#cloud-key-field').hidden = method !== 'publickey';
    this.get('#cloud-key-file-field').hidden = method !== 'publickey';
    this.field('privateKeyFile').disabled = method !== 'publickey';
    this.get('#cloud-keychain-field').hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令
    this.get('#cloud-key-passphrase-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.field('keychainId').required = method === 'keychain';
    if (method === 'keychain') void this.actions.keychain.load();
  }

  private showFormResult(message: string, ok: boolean): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  private async test(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    const value = (name: string) => this.field(name).value;
    const selection = value('authMethod');
    const method: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
    let password = method === 'password' ? value('password') : '';
    let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
    const keychainId = selection === 'keychain' ? value('keychainId') : '';
    let keyPassphrase = method === 'publickey' ? value('keyPassphrase') : '';

    this.busy = true;
    const testButton = this.get<HTMLButtonElement>('#test-cloud-host');
    const saveButton = this.get<HTMLButtonElement>('#save-cloud-host');
    testButton.disabled = true; saveButton.disabled = true;
    testButton.textContent = '测试中…';
    this.get('#host-form-error').hidden = true;
    try {
      // 编辑既有主机时凭据可以留空以沿用原凭据，这里取回已保存凭据做真实探测，
      // 保证测试与后续保存使用同一份凭据。
      const keepCredential = this.editing?.authMethod === method && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === this.editing.keychainId : !privateKey && !this.editing.keychainId);
      if (this.editing && keepCredential) {
        const saved = await hostCredentials(this.editing.id, this.editing.jumpHostId);
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      const result = await testConnection({
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod: method, fingerprint: value('fingerprint').trim(),
        jumpHostId: value('jumpHostId') || undefined,
        ...(method === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(method === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
      });
      const detail = result.ok && result.fingerprint ? `（服务器指纹 ${result.fingerprint}）` : '';
      this.showFormResult(`${result.message}${detail}`, result.ok);
    } catch (error) {
      this.showFormResult(error instanceof Error ? error.message : '测试失败。', false);
    } finally {
      this.busy = false;
      testButton.disabled = false; saveButton.disabled = false;
      testButton.textContent = '测试连接';
    }
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#save-cloud-host'); button.disabled = true; button.textContent = '加密保存中…';
    const value = (name: string) => this.field(name).value;
    const input: HostInput = {
      jumpHostId: value('jumpHostId'),
      name: value('name'), group: value('group'), host: value('host').trim(), port: Number(value('port')),
      username: value('username').trim(), authMethod: value('authMethod') === 'password' ? 'password' : 'publickey',
      fingerprint: value('fingerprint').trim(), initialCommand: value('initialCommand'), termType: value('termType'), encoding: value('encoding'),
      note: value('note'),
    };
    if (value('authMethod') === 'keychain') input.keychainId = value('keychainId');
    else {
      const credential = input.authMethod === 'password' ? 'password' : 'privateKey';
      if (value(credential) || !this.editing || this.editing.authMethod !== input.authMethod || this.editing.keychainId) input[credential] = value(credential);
    }
    // 私钥口令留空表示沿用旧值；但若本次换了新私钥，留空就是「新私钥无口令」。
    if (input.authMethod === 'publickey') {
      const passphrase = value('keyPassphrase');
      if (passphrase || input.privateKey !== undefined) input.keyPassphrase = passphrase;
    }
    try {
      const saved = await saveHost(input, this.editing?.id);
      this.dialog.close(); await this.refresh();
      // 新主机或改过地址的主机还没有采集结果，保存后立即测一次，不必再手动点刷新。
      if (!saved.stats) void this.probeHost(saved.id);
    } catch (error) {
      this.get('#host-form-error').textContent = error instanceof Error ? error.message : '保存失败。';
      this.get('#host-form-error').hidden = false;
    } finally { this.busy = false; button.disabled = false; button.textContent = '加密保存'; }
  }
}

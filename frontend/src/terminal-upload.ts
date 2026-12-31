// 终端里的图片粘贴与文件拖拽上传：把剪贴板里的图片 / 拖进来的文件经文件管理器的
// SFTP 通道传到远端 ~/edgessh-uploads/，传完在光标处插入远端路径（和本机终端把图片
// 存成临时文件再插入路径的习惯一致）。不探测 shell 当前目录——那要往会话里发命令。
import type { Terminal } from '@xterm/xterm';
import type { FileManager } from './file-manager';

export interface TerminalUploadOptions {
  terminal: Terminal;
  /** 终端所在元素：paste / 拖拽事件与提示浮层都挂它。 */
  element: HTMLElement;
  /** 终端使用的文件管理器实例（同一 SSH 会话的 SFTP 通道）。 */
  fileManager: () => FileManager | undefined;
  /** SSH 会话是否已连接；未连接时不拦截也不上传。 */
  connected: () => boolean;
  localize: (zh: string, en: string) => string;
  notify: (message: string, error?: boolean) => void;
  /** 在光标处插入文字（一般传 terminal.paste）。 */
  insertText: (text: string) => void;
  /** 单文件上限，默认 100 MiB。 */
  maxBytes?: number;
}

const UPLOAD_DIR_NAME = 'edgessh-uploads';
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const BUSY_RETRIES = 3;
const BUSY_RETRY_DELAY_MS = 2_000;
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
};

interface QueueItem { file: File; name: string }

export function installTerminalUpload(options: TerminalUploadOptions): void {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const element = options.element;
  const queue: QueueItem[] = [];
  let running = false;
  /** 每次连接的落盘目录与其中已有文件名（同名自动加时间后缀）。 */
  let directory: { home: string; path: string; names: Set<string> } | null = null;
  let overlay: HTMLDivElement | null = null;
  let overlayTimer = 0;

  const stamp = () => {
    const now = new Date();
    const pad = (value: number, width = 2) => String(value).padStart(width, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  };

  const sanitizeName = (raw: string) => raw.replace(/[\\/:*?"<>|\x00-\x1f']/g, '_').trim() || 'file';

  const pasteName = (file: File) => {
    const extension = EXTENSIONS[file.type] ?? 'bin';
    return `paste-${stamp()}.${extension}`;
  };

  const showOverlay = () => {
    if (!overlay) return;
    overlay.hidden = false;
    window.clearTimeout(overlayTimer);
    // dragleave 在经过子元素时也会触发，靠 dragover 的持续心跳来收尾更可靠。
    overlayTimer = window.setTimeout(() => { overlay!.hidden = true; }, 150);
  };

  const hideOverlay = () => {
    window.clearTimeout(overlayTimer);
    overlayTimer = 0;
    if (overlay) overlay.hidden = true;
  };

  const ensureDirectory = async () => {
    const manager = options.fileManager();
    if (!manager || !options.connected()) {
      throw new Error(options.localize('SSH 未连接，无法上传。', 'SSH is not connected; upload cancelled.'));
    }
    const home = manager.homeDirectory;
    if (directory?.home !== home) directory = null;
    if (!directory) {
      const path = home === '/' ? `/${UPLOAD_DIR_NAME}` : `${home}/${UPLOAD_DIR_NAME}`;
      let names: string[];
      try {
        names = (await manager.fetchDirectoryEntries(path)).entries.map((entry) => entry.name);
      } catch {
        await manager.ensureRemoteDirectory(path);
        names = (await manager.fetchDirectoryEntries(path)).entries.map((entry) => entry.name);
      }
      directory = { home, path, names: new Set(names) };
    }
    return directory;
  };

  const runOne = async (item: QueueItem): Promise<void> => {
    const { path, names } = await ensureDirectory();
    let name = item.name;
    if (names.has(name)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const extension = dot > 0 ? name.slice(dot) : '';
      name = `${stem}-${stamp()}${extension}`;
    }
    const remote = `${path}/${name}`;
    for (let attempt = 1; ; attempt += 1) {
      const manager = options.fileManager();
      if (!manager || !options.connected()) throw new Error(options.localize('SSH 已断开，上传中止。', 'SSH disconnected; upload aborted.'));
      try {
        await new Promise<void>((resolve, reject) => {
          void manager.upload(item.file, remote, { onDone: (error) => (error ? reject(new Error(error)) : resolve()) });
        });
        break;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // 文件管理器正在传别的文件时稍等重试；其余失败直接报告。
        if (reason !== 'busy' || attempt > BUSY_RETRIES) throw error instanceof Error ? error : new Error(reason);
        await new Promise((resolve) => window.setTimeout(resolve, BUSY_RETRY_DELAY_MS));
      }
    }
    names.add(name);
    options.insertText(`'${remote}'`);
  };

  const pump = () => {
    if (running) return;
    const next = queue.shift();
    if (!next) return;
    running = true;
    void runOne(next)
      .then(() => {
        options.notify(options.localize(`已上传 ${next.name}，路径已插入终端。`, `Uploaded ${next.name}; path inserted.`), false);
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        const copy = reason === 'busy'
          ? options.localize('文件通道忙，上传已放弃。', 'File channel busy; upload abandoned.')
          : reason === 'cancelled'
            ? options.localize('上传已取消。', 'Upload cancelled.')
            : `${options.localize('上传失败', 'Upload failed')}：${reason}`;
        options.notify(`${next.name}：${copy}`, true);
      })
      .finally(() => {
        running = false;
        pump();
      });
  };

  const enqueue = (file: File, name: string) => {
    if (file.size > maxBytes) {
      options.notify(options.localize(`「${name}」超过 100 MiB，已跳过；大文件请用文件管理器上传。`, `“${name}” exceeds 100 MiB and was skipped; use the file manager for large files.`), true);
      return;
    }
    queue.push({ file, name });
    pump();
  };

  // 剪贴板里的图片：拦下来传服务器，别让二进制糊进终端。
  element.addEventListener('paste', (event) => {
    if (!options.connected()) return;
    const images = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null && file.size > 0);
    if (images.length === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    for (const file of images) enqueue(file, pasteName(file));
  }, true);

  // 拖拽上传：给个高亮浮层，松手按顺序传。
  element.addEventListener('dragover', (event) => {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    showOverlay();
  });
  element.addEventListener('drop', (event) => {
    hideOverlay();
    if (!options.connected() || !event.dataTransfer) return;
    const entries = Array.from(event.dataTransfer.items ?? []).map((item) => item.webkitGetAsEntry?.() ?? null);
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    files.forEach((file, index) => {
      // 拖进来的是文件夹时跳过：单文件上传不支持递归，提示走别的路。
      if (entries[index]?.isDirectory) {
        options.notify(options.localize(`「${file.name}」是文件夹，已跳过；请用文件管理器上传目录。`, `“${file.name}” is a folder and was skipped; use the file manager for directories.`), true);
        return;
      }
      enqueue(file, sanitizeName(file.name));
    });
  });

  overlay = document.createElement('div');
  overlay.className = 'terminal-drop-overlay';
  overlay.hidden = true;
  overlay.textContent = options.localize('松手上传到 ~/edgessh-uploads/', 'Drop to upload to ~/edgessh-uploads/');
  element.appendChild(overlay);
}

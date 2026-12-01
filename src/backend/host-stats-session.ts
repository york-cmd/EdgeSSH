import type { SSHConnectionConfig } from '../types';
import { SSHSession } from './session';
import type { ProbeSession } from './host-stats-probe';

const OPEN = 1;

/**
 * 探测用的桩 WebSocket：SSHSession 只依赖 readyState / send / close 这三个成员，
 * 单测也是这样驱动会话的。这里把下发的 JSON 报文交给探测逻辑，不建立真实连接。
 */
class ProbeSocket {
  readyState = OPEN;
  constructor(private readonly onMessage: (frame: string) => void, private readonly onClosed: () => void) {}

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState !== OPEN) return;
    if (typeof data === 'string') this.onMessage(data);
  }

  close(): void {
    if (this.readyState === OPEN) this.onClosed();
    // 3 = WebSocket.CLOSED；不用全局常量，避免对运行时全局对象的依赖。
    this.readyState = 3;
  }
}

/** 在已建立的 TCP 连接上跑一次 exec 会话（连接 → 认证 → 执行 → 断开）。 */
export function execWithSession(socket: Socket, config: SSHConnectionConfig, onMessage: (frame: string) => void): ProbeSession {
  let settleDone: () => void = () => undefined;
  let failDone: (error: unknown) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => { settleDone = resolve; failDone = reject; });
  const ws = new ProbeSocket(onMessage, settleDone);
  const session = new SSHSession(ws as unknown as WebSocket, socket, config);
  // 握手由 readLoop 异步推进，失败统一走 error 报文；这里只捕获连接建立阶段的异常。
  void session.start().catch(failDone);
  return {
    done,
    respond: (frame) => session.handleClientMessage(frame),
    close: () => session.close(true),
  };
}

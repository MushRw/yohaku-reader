/**
 * Typed errors so the UI can react differently to "you are offline",
 * "this line is dead" and "the server said no" instead of showing one
 * generic timeout dialog for everything.
 */

export type SiteErrorKind =
  | 'timeout'
  | 'network'
  | 'http'
  | 'decrypt'
  | 'business'
  | 'unauthorized'
  | 'bootstrap'
  | 'aborted';

export interface SiteErrorInit {
  kind: SiteErrorKind;
  message?: string;
  path?: string;
  host?: string;
  status?: number;
  cause?: unknown;
  retryable?: boolean;
}

export class SiteError extends Error {
  readonly kind: SiteErrorKind;
  readonly path?: string;
  readonly host?: string;
  readonly status?: number;
  readonly cause?: unknown;
  readonly retryable: boolean;

  constructor(init: SiteErrorInit) {
    super(init.message ?? init.kind);
    this.name = 'SiteError';
    this.kind = init.kind;
    this.path = init.path;
    this.host = init.host;
    this.status = init.status;
    this.cause = init.cause;
    this.retryable =
      init.retryable ??
      (init.kind === 'timeout' || init.kind === 'network' || (init.kind === 'http' && (init.status ?? 0) >= 500));
  }

  /** Short, human-readable label suitable for a toast. */
  get label(): string {
    switch (this.kind) {
      case 'timeout':
        return '请求超时';
      case 'network':
        return '网络不可用';
      case 'http':
        return `服务异常 ${this.status ?? ''}`.trim();
      case 'decrypt':
        return '数据解析失败';
      case 'business':
        return this.message || '请求被拒绝';
      case 'unauthorized':
        return '登录已失效';
      case 'bootstrap':
        return '线路获取失败';
      case 'aborted':
        return '已取消';
    }
  }
}

export function isJmError(e: unknown): e is SiteError {
  return e instanceof SiteError;
}

export function isAbort(e: unknown): boolean {
  return (
    (e instanceof DOMException && e.name === 'AbortError') ||
    (typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError')
  );
}

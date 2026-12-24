/**
 * Optional cloud account and `.ysrc` vault, served by `cloudflare/worker.js`
 * at the same origin as the app.
 *
 * The hosted build is still a static SPA: detecting `/api/health` is the only
 * thing that turns this module on. A plain static host (or the Android/desktop
 * shell, which has no same-origin `/api`) answers 404 or HTML, so the settings
 * section stays hidden and nothing changes for existing builds.
 *
 * Only `.ysrc` archives and their metadata are stored here. Reading history,
 * follows, downloads and image bytes never reach Cloudflare.
 */

import { isDesktopShell } from './native-bridge';
import { packageBytes, type StoredPackage } from './script-files';

export interface CloudUser {
  email: string;
}

export interface CloudPackage {
  id: string;
  name: string;
  version: string;
  size: number;
  sha256: string;
  updatedAt: number;
}

let available: Promise<boolean> | null = null;

/** True only when the page is served by the Worker that implements `/api/*`. */
export function cloudAvailable(): Promise<boolean> {
  if (available) return available;
  available = (async () => {
    const scope = window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } };
    if (isDesktopShell || scope.Capacitor?.isNativePlatform?.() === true) return false;
    try {
      const response = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) return false;
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('application/json')) return false;
      const data = (await response.json()) as { cloud?: unknown };
      return data?.cloud === true;
    } catch {
      return false;
    }
  })();
  return available;
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch {
    /* non-JSON error body */
  }
  return `请求失败（${response.status}）`;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as T;
}

/** Current account, or null when signed out (or the backend is unreachable). */
export async function cloudMe(): Promise<CloudUser | null> {
  try {
    const data = await api<{ user: CloudUser }>('/api/auth/me');
    return data.user;
  } catch {
    return null;
  }
}

export async function cloudRegister(email: string, password: string): Promise<CloudUser> {
  const data = await api<{ user: CloudUser }>('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return data.user;
}

export async function cloudLogin(email: string, password: string): Promise<CloudUser> {
  const data = await api<{ user: CloudUser }>('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return data.user;
}

export async function cloudLogout(): Promise<void> {
  await api<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
}

export async function cloudList(): Promise<CloudPackage[]> {
  const data = await api<{ packages: CloudPackage[] }>('/api/sources');
  return data.packages;
}

/** Upload one installed package, using its original bytes when available. */
export async function cloudUpload(record: StoredPackage): Promise<CloudPackage> {
  const bytes = await packageBytes(record);
  const form = new FormData();
  form.append('name', record.manifest.name);
  form.append('version', record.manifest.version);
  form.append('file', new Blob([bytes], { type: 'application/zip' }), `${record.id}.ysrc`);
  const data = await api<{ package: CloudPackage }>(`/api/sources/${encodeURIComponent(record.id)}`, {
    method: 'PUT',
    body: form,
  });
  return data.package;
}

export async function cloudDownload(id: string): Promise<ArrayBuffer> {
  const response = await fetch(`/api/sources/${encodeURIComponent(id)}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  return response.arrayBuffer();
}

export async function cloudDelete(id: string): Promise<void> {
  await api<{ ok: boolean }>(`/api/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

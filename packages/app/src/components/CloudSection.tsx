/**
 * Optional account + personal `.ysrc` storage for the Cloudflare build.
 *
 * The section renders nothing unless `/api/health` answers as a cloud
 * deployment, so local/desktop/Android builds and plain static hosts are
 * unchanged. Uploads are explicit: importing a source never silently sends its
 * code to a server, and restoring is one click per package.
 */

import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../lib/store';
import { ConfirmDialog, Icon } from './ui';
import { formatBytes } from '../lib/offline';
import { listPackages, type StoredPackage } from '../lib/script-files';
import {
  cloudAvailable,
  cloudDelete,
  cloudDownload,
  cloudList,
  cloudLogin,
  cloudLogout,
  cloudMe,
  cloudRegister,
  cloudUpload,
  type CloudPackage,
  type CloudUser,
} from '../lib/cloud';
import { installNotice, installScriptBytes } from '../lib/sources';
import { activateImportedSource } from '../lib/active';

function dateLabel(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString('zh-CN');
  } catch {
    return '';
  }
}

export function CloudSection() {
  const { toast } = useApp();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [user, setUser] = useState<CloudUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [remote, setRemote] = useState<CloudPackage[]>([]);
  const [local, setLocal] = useState<StoredPackage[]>([]);
  const [removing, setRemoving] = useState<CloudPackage | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const ok = await cloudAvailable();
      if (!alive) return;
      setAvailable(ok);
      if (ok) {
        const me = await cloudMe();
        if (alive) setUser(me);
      }
      if (alive) setChecking(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const [cloud, localRows] = await Promise.all([cloudList(), listPackages()]);
    setRemote(cloud);
    setLocal(localRows);
  }, []);

  useEffect(() => {
    if (!user) {
      setRemote([]);
      void listPackages().then(setLocal);
      return;
    }
    void refresh().catch((e: unknown) => {
      setError(e instanceof Error ? e.message : '读不到云端图源');
    });
  }, [user, refresh]);

  const submitAuth = async (mode: 'login' | 'register') => {
    if (busy) return;
    const mail = email.trim();
    if (!mail || !password) {
      setError('请输入邮箱和密码');
      return;
    }
    setBusy(mode);
    setError('');
    try {
      const next = mode === 'register' ? await cloudRegister(mail, password) : await cloudLogin(mail, password);
      setPassword('');
      setUser(next);
      toast(mode === 'register' ? '账号已创建并登录' : `已登录 ${next.email}`);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : '登录失败');
    } finally {
      setBusy('');
    }
  };

  const leave = async () => {
    if (busy) return;
    setBusy('logout');
    setError('');
    try {
      await cloudLogout();
      setUser(null);
      setEmail('');
      toast('已退出云端账号');
    } catch (e) {
      toast(e instanceof Error ? e.message : '退出失败');
    } finally {
      setBusy('');
    }
  };

  const uploadAll = async () => {
    if (busy) return;
    if (local.length === 0) {
      toast('本机还没有脚本图源，先导入一个 .ysrc');
      return;
    }
    setBusy('upload');
    setError('');
    let done = 0;
    try {
      for (const record of local) {
        await cloudUpload(record);
        done += 1;
      }
      await refresh();
      toast(`已上传 ${done} 个图源到云端`);
    } catch (e) {
      if (done > 0) await refresh().catch(() => undefined);
      const message = e instanceof Error && e.message ? e.message : '上传失败';
      setError(done > 0 ? `已上传 ${done} 个，之后失败：${message}` : message);
    } finally {
      setBusy('');
    }
  };

  const restore = async (pkg: CloudPackage) => {
    if (busy) return;
    setBusy(`restore:${pkg.id}`);
    setError('');
    try {
      const bytes = await cloudDownload(pkg.id);
      const outcome = await installScriptBytes(bytes);
      activateImportedSource(outcome.record.id);
      toast(installNotice(outcome));
      await refresh();
    } catch (e) {
      toast(e instanceof Error && e.message ? e.message : '取回失败');
    } finally {
      setBusy('');
    }
  };

  const removeRemote = async () => {
    const target = removing;
    if (!target) return;
    setRemoving(null);
    setBusy(`delete:${target.id}`);
    setError('');
    try {
      await cloudDelete(target.id);
      await refresh();
      toast(`已从云端删除 ${target.name}`);
    } catch (e) {
      toast(e instanceof Error && e.message ? e.message : '删除失败');
    } finally {
      setBusy('');
    }
  };

  if (checking || !available) return null;

  const localById = new Map(local.map((row) => [row.id, row]));

  if (!user) {
    return (
      <div className="section">
        <div className="section__head">
          <div className="section__title">云端图源</div>
        </div>
        <div className="small muted px">
          登录后可以把这台设备的脚本图源存到 Cloudflare 上的个人空间，换设备再取回。只存
          <code>.ysrc</code> 文件本身，不存阅读记录；图片仍由浏览器直连图床。
        </div>
        <div className="fields">
          <input
            className="field"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder="邮箱"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <input
            className="field"
            type="password"
            autoComplete="current-password"
            placeholder="密码（至少 8 位）"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error ? (
            <div className="small px" style={{ color: 'var(--danger)' }}>
              {error}
            </div>
          ) : null}
          <button className="btn btn--primary btn--block" disabled={Boolean(busy)} onClick={() => void submitAuth('login')}>
            {busy === 'login' ? '登录中…' : '登录'}
          </button>
          <button className="btn btn--block" disabled={Boolean(busy)} onClick={() => void submitAuth('register')}>
            {busy === 'register' ? '注册中…' : '注册新账号'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="section">
      <div className="section__head">
        <div className="section__title">云端图源</div>
      </div>
      <div className="small muted px">
        已登录 {user.email}。只保存 <code>.ysrc</code> 和版本信息；阅读图片由浏览器直接请求图床，不经过 Cloudflare。
      </div>
      <div className="rows">
        <button className="row" onClick={() => void uploadAll()} disabled={Boolean(busy)}>
          <Icon name="upload" size={19} />
          <span className="row__label">
            上传本机图源
            <div className="row__sub">
              {busy === 'upload'
                ? '上传中…'
                : local.length === 0
                  ? '本机还没有脚本图源'
                  : `把本机 ${local.length} 个脚本图源保存到云端（同 id 覆盖）`}
            </div>
          </span>
        </button>
        {remote.length === 0 ? (
          <div className="row row--static">
            <span className="row__label">
              云端还没有图源
              <div className="row__sub">先在「图源」里导入 .ysrc，再点上面的「上传本机图源」</div>
            </span>
          </div>
        ) : (
          remote.map((pkg) => {
            const localRow = localById.get(pkg.id);
            const same = Boolean(localRow && localRow.manifest.version === pkg.version && localRow.size === pkg.size);
            const restoring = busy === `restore:${pkg.id}`;
            return (
              <div className="row row--static" key={pkg.id}>
                <span className="row__label">
                  {pkg.name}
                  <div className="row__sub">
                    v{pkg.version} · {formatBytes(pkg.size)} · {dateLabel(pkg.updatedAt)}
                    {localRow && !same ? ` · 本机 v${localRow.manifest.version}` : ''}
                  </div>
                </span>
                {same ? (
                  <span className="chip">已在本机</span>
                ) : (
                  <button className="chip" disabled={Boolean(busy)} onClick={() => void restore(pkg)}>
                    {restoring ? '取回中…' : '取回到本机'}
                  </button>
                )}
                <button
                  className="chip chip--icon"
                  aria-label={`从云端删除 ${pkg.name}`}
                  title="从云端删除"
                  disabled={Boolean(busy)}
                  onClick={() => setRemoving(pkg)}
                >
                  <Icon name="trash" size={13} strokeWidth={2} />
                </button>
              </div>
            );
          })
        )}
        <button className="row" onClick={() => void leave()} disabled={Boolean(busy)}>
          <Icon name="close" size={19} />
          <span className="row__label">
            退出登录
            <div className="row__sub">只清除这台设备上的会话，云端文件保留</div>
          </span>
        </button>
      </div>
      {error ? (
        <div className="small px" style={{ color: 'var(--danger)' }}>
          {error}
        </div>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={`从云端删除「${removing.name}」？`}
          detail="只删除 Cloudflare 上的副本，本机已安装的图源不受影响。"
          confirmLabel="删除"
          danger
          onConfirm={() => void removeRemote()}
          onCancel={() => setRemoving(null)}
        />
      ) : null}
    </div>
  );
}

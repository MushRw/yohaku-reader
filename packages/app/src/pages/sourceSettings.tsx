/**
 * One source's settings.
 *
 * Sources differ in what they can be configured with, not in whether they have
 * a settings screen: a folder is to the local shelf what an account is to the
 * site. Putting each source's own knobs behind its own row is what keeps the
 * global settings page about the app rather than about one backend.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  LOCAL_SOURCE_ID,
  getSource,
  type Source,
  type SourceAccount,
  type SourceLine,
  type SourceLineProbe,
} from '@yohaku/source';
import { Icon, StateView } from '../components/ui';
import { useApp } from '../lib/store';
import { goBack, navigate } from '../lib/router';
import { localSource } from '../lib/sources';
import { pickFolder, readLocalRoot, writeLocalRoot } from '../lib/local-library';
import { isDesktopShell } from '../lib/native-bridge';
import { displayName, hasAccount, lastUsername, signIn, signOut } from '../lib/account';

export function SourceSettingsPage({ id }: { id: string }) {
  const source = getSource(id);

  if (!source) {
    return (
      <>
        <SourceBar title="图源设置" />
        <StateView
          icon="search"
          title="这个图源不存在"
          detail="可能已被删除，回到设置里重新添加"
          actionLabel="回到设置"
          onAction={() => navigate({ name: 'settings' }, true)}
        />
      </>
    );
  }

  return (
    <>
      <SourceBar title={source.name} />
      {source.id === LOCAL_SOURCE_ID ? <LocalFolderSettings /> : null}
      {source.caps.lines ? <LineSettings source={source} /> : null}
      {hasAccount(source) ? <AccountSettings source={source} /> : null}
      {source.id !== LOCAL_SOURCE_ID && !hasAccount(source) && !source.caps.lines ? (
        <div className="section">
          <div className="rows">
            <div className="row row--static">
              <Icon name="info" size={19} />
              <span className="row__label">
                这个图源没有可配置项
                <div className="row__sub">它的地址和账号在添加时就已经确定了</div>
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * 延迟分档：点和数字药丸共用一套阈值。
 *
 * 比原来的 600/1200 ms 宽一档：这几条线路跨境，正常工作的那条也要一两秒，
 * 按老阈值会把唯一能用的线画成红的，正好误导了要看这块的人。
 */
function latencyTone(ms: number | null | undefined): 'ok' | 'mid' | 'bad' {
  if (ms === null || ms === undefined) return 'bad';
  if (ms < 1200) return 'ok';
  if (ms < 3000) return 'mid';
  return 'bad';
}

/**
 * 这个图源能用哪几个地址，各自多快，以及现在用的是哪一个。
 *
 * The lines belong to the source, not to the app: a script knows which
 * domains the site answers on, and a source with a single address has nothing
 * to show. That is why this block is keyed on `caps.lines` and drawn here,
 * on the source's own page, instead of in the app's settings.
 *
 * It measures on open. A list of hosts without numbers would answer the
 * question "why does this not load" with "here are some domains", which is not
 * an answer; the failing status ("HTTP 500") is the useful part.
 */
function LineSettings({ source }: { source: Source }) {
  const { toast } = useApp();
  const [lines, setLines] = useState<SourceLine[] | null>(null);
  const [probes, setProbes] = useState<Record<string, SourceLineProbe>>({});
  const [probing, setProbing] = useState(false);
  const [switching, setSwitching] = useState('');

  const measure = useCallback(async () => {
    if (!source.lines || !source.probeLines) return;
    setProbing(true);
    try {
      setLines(await source.lines());
      const results = await source.probeLines();
      const next: Record<string, SourceLineProbe> = {};
      for (const result of results) next[result.host] = result;
      setProbes(next);
    } catch (error) {
      toast(error instanceof Error ? error.message : '读不到线路');
    } finally {
      setProbing(false);
    }
  }, [source, toast]);

  useEffect(() => {
    void measure();
  }, [measure]);

  const choose = async (host: string) => {
    if (!source.useLine || switching) return;
    setSwitching(host);
    try {
      await source.useLine(host);
      if (source.lines) setLines(await source.lines());
      toast(`已切到 ${host}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : '切换失败');
    } finally {
      setSwitching('');
    }
  };

  const worst = lines && lines.length > 0 && lines.every((line) => {
    const probe = probes[line.host];
    return probe && probe.ms === null;
  });

  return (
    <div className="section">
      <div className="section__head">
        <div className="section__title">网络线路</div>
        <button className="section__more" onClick={() => void measure()} disabled={probing}>
          {probing ? '测速中…' : '重新测速'}
        </button>
      </div>

      <div className="rows">
        {lines === null ? (
          <div className="row row--static">
            <span className="dot dot--mid" />
            <span className="row__label muted">{probing ? '正在测速…' : '还没有读到线路'}</span>
          </div>
        ) : null}

        {lines !== null && lines.length === 0 ? (
          <div className="row row--static">
            <span className="dot dot--bad" />
            <span className="row__label muted">这个图源没有报告任何线路</span>
          </div>
        ) : null}

        {(lines ?? []).map((line) => {
          const probe = probes[line.host];
          const ms = probe?.ms ?? null;
          /* `note` 比数字重要：500 说明线路在，但它在拒绝这批请求。 */
          const tone = probe?.note ? 'bad' : latencyTone(ms);
          return (
            <button className="row" key={line.host} onClick={() => void choose(line.host)}>
              <span className={`dot dot--${tone}`} />
              <span className="row__label">
                {line.label || line.host}
                <div className="row__sub">
                  {line.host}
                  {probe?.note ? ` · ${probe.note}` : ''}
                </div>
              </span>
              <span className={`latency latency--${tone}`}>
                {probing && !probe ? '…' : ms === null ? '超时' : `${Math.round(ms)} ms`}
              </span>
              {/* 给勾留一列，每行的数字才会有同一条右边。 */}
              {line.current ? <Icon name="check" size={18} /> : <span className="row__slot" />}
            </button>
          );
        })}
      </div>

      <div className="small muted px mt-2">
        {worst
          ? '现在没有一条能用的线路：延迟数字后面跟着 500 说明连得上但服务器拒绝，超时说明连不上。'
          : '线路延迟越低越好。请求失败时会自动换线重试，也可以点一行手动换过去。'}
      </div>
    </div>
  );
}

/**
 * The signed-in account for a source that has one.
 *
 * Two states, one block: signed out is a form, signed in is a row with the
 * name and a way out. It sits on the source's page because the session is the
 * source's — the app itself has no idea what an account is.
 */
function AccountSettings({ source }: { source: Source }) {
  const { toast } = useApp();
  /* Asked of *this* source, not of the active one: the page can be showing a
     source the reader is not browsing. */
  const [user, setUser] = useState<SourceAccount | null>(null);
  const [username, setUsername] = useState(lastUsername);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setError('');
    setUser(null);
    void source
      .account?.()
      .then((next) => {
        if (alive) setUser(next);
      })
      .catch(() => {
        /* An unreachable line is not "signed out"; the form is the honest
           fallback, and signing in again is what the reader would try. */
      });
    return () => {
      alive = false;
    };
  }, [source.id, tick]);

  const submit = async () => {
    if (busy) return;
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const account = await signIn(source, username.trim(), password);
      setPassword('');
      setUser(account);
      window.dispatchEvent(new Event('yohaku:account'));
      toast(`已登录 ${displayName(account)}`);
    } catch (e) {
      /* The source's own wording: "无效的用户名和/或密码!" is more use than
         "登录失败". */
      const message = e instanceof Error && e.message ? e.message : '登录失败';
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    try {
      await signOut(source);
      setUser(null);
      window.dispatchEvent(new Event('yohaku:account'));
      toast('已退出登录');
    } finally {
      setBusy(false);
    }
    /* Re-ask once: a source that keeps its session somewhere surprising gets
       the last word, not this page's assumption. */
    setTick((value) => value + 1);
  };

  if (user) {
    return (
      <div className="section">
        <div className="section__head">
          <div className="section__title">账号</div>
        </div>
        <div className="rows">
          <div className="row row--static">
            <span className="accountbar__avatar accountbar__avatar--on">
              {displayName(user).slice(0, 1).toUpperCase()}
            </span>
            <span className="row__label">
              {displayName(user)}
              <div className="row__sub">{user.detail || '已登录'}</div>
            </span>
          </div>
          <button className="row" onClick={() => void leave()} disabled={busy}>
            <Icon name="close" size={19} />
            <span className="row__label">
              退出登录
              <div className="row__sub">只是清掉这台机器上的会话，不会注销账号</div>
            </span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="section">
      <div className="section__head">
        <div className="section__title">账号</div>
      </div>
      <div className="fields">
        <input
          className="field"
          placeholder="用户名"
          value={username}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="username"
          spellCheck={false}
          onChange={(e) => {
            setUsername(e.target.value);
            setError('');
          }}
        />
        <input
          className="field"
          type="password"
          placeholder="密码"
          value={password}
          autoComplete="current-password"
          onChange={(e) => {
            setPassword(e.target.value);
            setError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
          }}
        />
        {error ? (
          <div className="auth__error" role="alert">
            {error}
          </div>
        ) : null}
        <button className="btn btn--primary btn--block" onClick={() => void submit()} disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
      </div>
      <div className="small muted px mt-2">
        登录后可同步收藏。账号密码交给这个图源自己处理，应用只保存它发回来的凭证。
      </div>
    </div>
  );
}

function SourceBar({ title }: { title: string }) {
  return (
    <div className="topbar">
      <button
        className="chip chip--icon"
        onClick={() => goBack({ name: 'settings' })}
        aria-label="返回"
      >
        <Icon name="back" size={14} strokeWidth={2.2} />
        图源
      </button>
      <div className="topbar__title">{title}</div>
    </div>
  );
}

interface Stats {
  books: number;
  chapters: number;
  pages: number;
}

function countStats(books: ReadonlyArray<{ chapters: ReadonlyArray<{ images: string[] }> }>): Stats {
  return books.reduce<Stats>(
    (total, book) => {
      total.books += 1;
      total.chapters += book.chapters.length;
      for (const chapter of book.chapters) total.pages += chapter.images.length;
      return total;
    },
    { books: 0, chapters: 0, pages: 0 },
  );
}

function LocalFolderSettings() {
  const { toast } = useApp();
  const [root, setRoot] = useState<string | null>(readLocalRoot);
  const [stats, setStats] = useState<Stats | null>(null);
  const [busy, setBusy] = useState<'' | 'picking' | 'scanning'>('');

  /* Show what the shelf looked like when the page opened, without the disk
     read if a scan already happened this session. */
  useEffect(() => {
    const shelf = localSource.shelf;
    if (shelf.length > 0) setStats(countStats(shelf));
  }, []);

  const rescan = async (force: boolean) => {
    setBusy('scanning');
    try {
      const books = await localSource.load(force);
      setStats(countStats(books));
      /* The home feed caches its first page; a new shelf has to invalidate
         that or the user lands back on the old (or empty) grid. */
      window.dispatchEvent(new Event('yohaku:sources'));
      return books.length;
    } finally {
      setBusy('');
    }
  };

  const choose = async () => {
    setBusy('picking');
    try {
      const picked = await pickFolder();
      if (!picked) {
        toast(isDesktopShell ? '没有选中文件夹' : '选择文件夹只在桌面版可用');
        return;
      }
      writeLocalRoot(picked);
      setRoot(picked);
      localSource.invalidate();
      const count = await rescan(true);
      toast(count > 0 ? `已加载 ${count} 本` : '这个文件夹里没有找到漫画');
    } catch (error) {
      toast(`扫描失败：${(error as Error)?.message ?? error}`);
    } finally {
      setBusy('');
    }
  };

  const clear = async () => {
    writeLocalRoot(null);
    setRoot(null);
    setStats(null);
    localSource.invalidate();
    localSource.load(true).catch(() => undefined);
    window.dispatchEvent(new Event('yohaku:sources'));
    toast('已取消文件夹');
  };

  if (!isDesktopShell) {
    return (
      <div className="section">
        <div className="rows">
          <div className="row row--static">
            <Icon name="info" size={19} />
            <span className="row__label">
              本地漫画只在桌面版可用
              <div className="row__sub">安卓版请添加 OPDS 书库或导入脚本图源</div>
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="section">
        <div className="section__head">
          <div className="section__title">漫画文件夹</div>
        </div>
        <div className="rows">
          <button className="row" onClick={choose} disabled={busy !== ''}>
            <Icon name="library" size={19} />
            <span className="row__label">
              {root ? '更换文件夹' : '选择文件夹'}
              <div className="row__sub" style={{ wordBreak: 'break-all' }}>
                {root ?? '还没有选择；书架的每一本来自这个文件夹的一个子文件夹'}
              </div>
            </span>
            <span className="row__action">{busy === 'picking' ? '选择中…' : '浏览'}</span>
          </button>

          <button className="row" onClick={() => void rescan(true)} disabled={busy !== '' || !root}>
            <Icon name="refresh" size={19} />
            <span className="row__label">
              重新扫描
              <div className="row__sub">
                {stats
                  ? `${stats.books} 本 · ${stats.chapters} 章 · ${stats.pages} 页`
                  : root
                    ? '还没有扫描'
                    : '选择文件夹后自动扫描'}
              </div>
            </span>
            <span className="row__action">{busy === 'scanning' ? '扫描中…' : '扫描'}</span>
          </button>

          {root ? (
            <button className="row" onClick={() => void clear()} disabled={busy !== ''}>
              <Icon name="close" size={19} />
              <span className="row__label">
                取消文件夹
                <div className="row__sub">只是不再显示，磁盘上的文件不会被改动</div>
              </span>
            </button>
          ) : null}
        </div>

        <div className="small muted px mt-2">
          每个子文件夹是一本漫画：文件夹里直接放图片算一章，只有子文件夹时每个子文件夹算一章。
          支持的图片格式：jpg、png、webp、avif、gif、bmp。阅读时图片从本机读取，不经过网络，
          也不会占「离线下载」的空间。
        </div>
      </div>
    </>
  );
}

/**
 * One source's settings.
 *
 * Sources differ in what they can be configured with, not in whether they have
 * a settings screen: a folder is to the local shelf what a line and an account
 * are to the site. Putting each source's own knobs behind its own row is what
 * keeps the global settings page about the app rather than about one backend.
 */

import { useEffect, useState } from 'react';
import { LOCAL_SOURCE_ID, getSource } from '@yohaku/source';
import { Icon, StateView } from '../components/ui';
import { useApp } from '../lib/store';
import { goBack, navigate } from '../lib/router';
import { localSource } from '../lib/sources';
import { pickFolder, readLocalRoot, writeLocalRoot } from '../lib/local-library';
import { isDesktopShell } from '../lib/native-bridge';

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
      {source.id === LOCAL_SOURCE_ID ? (
        <LocalFolderSettings />
      ) : (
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
      )}
    </>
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

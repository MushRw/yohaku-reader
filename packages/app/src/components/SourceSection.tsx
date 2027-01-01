/**
 * The source list in settings.
 *
 * Three things happen here and nowhere else: pick the source the app browses,
 * switch a source off without deleting it, and add or remove one. The built-in
 * source is listed like any other and can be switched off — it is only special
 * in that it cannot be deleted, because there is nothing left to delete if the
 * user changes their mind.
 *
 * Switching off is not deleting: history, follows and downloads point at a
 * source by id, so a switched-off source stays registered and its records keep
 * resolving. Only the picker and the default-source fallback look at the flag.
 */

import { useRef, useState } from 'react';
import type { Source } from '@yecomic/source';
import { useApp } from '../lib/store';
import {
  addOpdsSource,
  installNotice,
  installScriptSource,
  removeScriptSource,
  removeStoredSource,
} from '../lib/sources';
import {
  activateImportedSource,
  activeSourceId,
  enabledSources,
  knownSources,
  setActiveSource,
  setSourceEnabled,
  useSourcesVersion,
} from '../lib/active';
import { Icon, ConfirmDialog } from './ui';
import { navigate } from '../lib/router';

const KIND_LABEL: Record<string, string> = {
  builtin: '内置',
  opds: 'OPDS 书库',
  script: '脚本',
};

export function SourceSection() {
  const { toast } = useApp();
  const version = useSourcesVersion();
  const [adding, setAdding] = useState(false);
  /* Deleting a source is not undoable and its records stop resolving, so it
     asks first. The bin sits next to the switch — a mis-tap there used to
     delete a source outright, which is how a source the user meant to switch
     off simply vanished. */
  const [removing, setRemoving] = useState<Source | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  /* `knownSources()` is read through the registry, which does not re-render on
     its own; `version` is what drags this component along after an add, a
     delete or a switch. */
  const list: Source[] = knownSources();
  const current = activeSourceId();
  const enabledIds = new Set(enabledSources().map((source) => source.id));
  const enabledCount = enabledIds.size;

  const submit = () => {
    const target = url.trim();
    if (!/^https?:\/\//i.test(target)) {
      toast('请填写 http(s) 开头的书库地址');
      return;
    }
    const added = addOpdsSource({ name: name.trim() || '书库', url: target, user, password });
    setAdding(false);
    setName('');
    setUrl('');
    setUser('');
    setPassword('');
    /* A library someone just typed the address of is almost certainly the one
       they want to read next; making them find it in a list first is busywork. */
    setActiveSource(added.id);
    toast('已添加并切换');
  };

  /**
   * A picked `.ysrc`. Everything that can go wrong here (bad zip, missing
   * manifest, an oversized script) is reported by the parser as a sentence,
   * so the failure is shown as-is instead of being wrapped in "导入失败".
   */
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const outcome = await installScriptSource(file);
      activateImportedSource(outcome.record.id);
      toast(installNotice(outcome));
    } catch (error) {
      toast(error instanceof Error ? error.message : '这个文件读不了');
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const toggle = (source: Source, enabled: boolean) => {
    if (!enabled && enabledCount <= 1) {
      toast('至少保留一个可用的图源');
      return;
    }
    setSourceEnabled(source.id, enabled);
  };

  return (
    <div className="section" data-version={version}>
      <div className="section__head">
        <div className="section__title">图源</div>
        <button className="section__more" onClick={() => setAdding((value) => !value)}>
          <Icon name={adding ? 'close' : 'plus'} size={13} strokeWidth={2} />
          {adding ? '取消' : '添加'}
        </button>
        <button className="section__more" onClick={() => fileInput.current?.click()}>
          <Icon name="import" size={13} strokeWidth={2} />
          导入 .ysrc
        </button>
        {/* No `accept`: on Android the picker filters by MIME type, and a
            `.ysrc` has no registered type — it arrives as
            `application/octet-stream` and would be greyed out, leaving the
            user unable to pick the one file they came for. The parser rejects
            anything that is not a package with a sentence, which is a better
            filter than a guess about the MIME type. */}
        <input
          ref={fileInput}
          type="file"
          hidden
          onChange={(event) => void importFile(event.target.files?.[0])}
        />
      </div>

      {adding ? (
        <div className="fields">
          <input className="field" placeholder="名称（例如 我的书库）" value={name} onChange={(e) => setName(e.target.value)} />
          <input
            className="field"
            placeholder="OPDS 地址，例如 http://nas:25600/opds/v1.2/catalog"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <input className="field" placeholder="用户名（可选）" value={user} onChange={(e) => setUser(e.target.value)} autoCapitalize="off" />
          <input
            className="field"
            type="password"
            placeholder="密码（可选，保存在本机）"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button className="btn btn--primary btn--block" onClick={submit}>
            添加图源
          </button>
        </div>
      ) : null}

      <div className="rows">
        {list.map((source) => {
          const enabled = enabledIds.has(source.id);
          const isCurrent = source.id === current;
          return (
            <div className="row row--static" key={source.id} data-dim={enabled ? undefined : 'true'}>
              <div className="row__label">
                {/* The name is the browse affordance: it opens that source's own
                    catalogue without switching the app over to it. */}
                <button className="row__name" onClick={() => navigate({ name: 'source', id: source.id })}>
                  {source.name}
                  {isCurrent ? <span className="row__flag">当前</span> : null}
                </button>
                <div className="row__sub">
                  {KIND_LABEL[source.kind] ?? source.kind}
                  {source.version ? ` · v${source.version}` : ''}
                  {enabled ? '' : ' · 已停用'}
                </div>
              </div>
              {enabled && !isCurrent ? (
                <button
                  className="chip"
                  onClick={() => {
                    setActiveSource(source.id);
                    toast(`已切换到 ${source.name}`);
                  }}
                >
                  切换
                </button>
              ) : null}
              {/* Every source has settings, even when the answer is "nothing
                  to configure here": one place to look beats a rule. */}
              <button
                className="chip chip--icon"
                aria-label={`${source.name} 的设置`}
                title="设置"
                onClick={() => navigate({ name: 'sourceSettings', id: source.id })}
              >
                <Icon name="settings" size={13} strokeWidth={2} />
              </button>
              <button
                className={`switch${enabled ? ' switch--on' : ''}`}
                role="switch"
                aria-checked={enabled}
                aria-label={`${enabled ? '停用' : '启用'} ${source.name}`}
                onClick={() => toggle(source, !enabled)}
              >
                <i />
              </button>
              {source.kind !== 'builtin' ? (
                <button
                  className="chip chip--danger"
                  aria-label={`删除 ${source.name}`}
                  onClick={() => setRemoving(source)}
                >
                  <Icon name="trash" size={13} strokeWidth={2} />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {removing ? (
        <ConfirmDialog
          title={`删除 ${removing.name}？`}
          detail={
            removing.kind === 'script'
              ? '图源和它保存的登录状态一起删除。指向它的阅读记录、追更和下载会留在原处，但再也找不到这本书——重新导入同一个图源可以救回来。'
              : '书库地址和账号一起删除。指向它的阅读记录、追更和下载会留在原处，但再也找不到这本书。'
          }
          confirmLabel="删除"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            /* Stored config and installed package live in different places;
               removing the wrong one leaves a ghost row. */
            if (removing.kind === 'script') void removeScriptSource(removing.id);
            else removeStoredSource(removing.id);
            setRemoving(null);
            toast('已删除图源');
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Sign-in screen.
 *
 * Kept as a route rather than a modal so the Android back button behaves like
 * every other page, and so the keyboard never fights a bottom sheet.
 */

import { useState, type FormEvent } from 'react';
import { SiteError } from '@yohaku/site';
import { useApp } from '../lib/store';
import { backAfterLogin, displayName, lastUsername, signIn } from '../lib/account';
import { Icon } from '../components/ui';
import { goBack } from '../lib/router';

/** Turn an API failure into something worth reading. */
function describe(error: unknown): string {
  if (error instanceof SiteError) {
    switch (error.kind) {
      case 'unauthorized':
        return error.message || '用户名或密码不正确';
      case 'business':
        return error.message || '登录失败';
      case 'timeout':
        return '请求超时，换个线路再试';
      case 'network':
        return '连不上服务器，请检查网络后重试';
      default:
        return '登录失败，请稍后再试';
    }
  }
  return '登录失败，请稍后再试';
}

export function LoginPage() {
  const { toast } = useApp();
  const [username, setUsername] = useState(lastUsername);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ready = username.trim().length > 0 && password.length > 0 && !busy;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;

    setBusy(true);
    setError(null);
    try {
      const user = await signIn(username, password);
      toast(`欢迎回来，${displayName(user)}`);
      backAfterLogin();
    } catch (e) {
      setError(describe(e));
      setBusy(false);
    }
  };

  return (
    <>
      <div className="topbar">
        <button className="iconbtn" onClick={() => goBack({ name: 'library' })} aria-label="返回">
          <Icon name="back" size={22} />
        </button>
        <div className="topbar__title">登录</div>
      </div>

      <div className="auth">
        <div className="auth__head">
          <div className="auth__mark">
            <Icon name="heart" size={26} />
          </div>
          <div className="auth__title">登录账号</div>
          <div className="auth__sub">登录后可同步收藏，也能看到自己在其他设备上保存的内容</div>
        </div>

        <form className="auth__form" onSubmit={submit} noValidate>
          <label className="field">
            <span className="field__label">用户名 / 邮箱</span>
            <input
              type="text"
              value={username}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="username"
              spellCheck={false}
              enterKeyHint="next"
              onChange={(e) => {
                setUsername(e.target.value);
                setError(null);
              }}
            />
          </label>

          <label className="field">
            <span className="field__label">密码</span>
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              enterKeyHint="go"
              onChange={(e) => {
                setPassword(e.target.value);
                setError(null);
              }}
            />
          </label>

          {error ? (
            <div className="auth__error" role="alert">
              {error}
            </div>
          ) : null}

          <button className="btn btn--primary btn--block" type="submit" disabled={!ready}>
            {busy ? '登录中…' : '登录'}
          </button>
        </form>

        <div className="auth__note">
          账号密码只用于向官方接口换取登录凭证，本机仅保存凭证，不保存密码。
        </div>
      </div>
    </>
  );
}

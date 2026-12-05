/**
 * Error boundary.
 *
 * One malformed field should not blank the whole app — which is exactly what
 * happens when a render-time exception unmounts the React tree. This keeps the
 * failure local and tells the user what broke.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Icon } from './ui';
import { goBack } from '../lib/router';

interface Props {
  children: ReactNode;
  /** Remount the subtree when this changes (e.g. the route id). */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the message in logcat so a release build is still diagnosable.
    console.error('[ui] render failed', error?.message, info?.componentStack);
  }

  componentDidUpdate(prev: Props): void {
    if (prev.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;

    return (
      <div className="state">
        <div className="state__icon">
          <Icon name="close" size={22} />
        </div>
        <div className="state__title">页面渲染出错</div>
        <div className="small" style={{ maxWidth: 280, wordBreak: 'break-word' }}>
          {this.state.error.message}
        </div>
        <button className="btn" style={{ marginTop: 6 }} onClick={() => this.setState({ error: null })}>
          重试
        </button>
        <button className="btn" onClick={() => goBack({ name: 'home' })}>
          返回
        </button>
      </div>
    );
  }
}

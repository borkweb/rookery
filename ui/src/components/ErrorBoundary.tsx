// A screen that throws while it renders, for example on an answer of a shape the page does not expect, shows an error and
// a way back instead of a blank page. A new route (resetKey) clears the error and draws the screen again.
import { Component, type ReactNode } from 'react';
import { ApiError } from '../api';
import { ErrorBanner } from './ui';

export class ErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <ErrorBanner error={new ApiError(0, 'page_error', `This page could not be drawn: ${error.message}`, 'refresh, or go back to the boards')}>
        <div className="hint"><a href="#/">Show the boards</a></div>
      </ErrorBanner>
    );
  }
}

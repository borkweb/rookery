// A screen that throws while it renders shows an error and a way back, not a blank page, and a new route draws again.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Boom({ on }: { on: boolean }): never | string {
  if (on) throw new Error('labels is not an object');
  return 'drawn';
}

it('shows the error with a link to the boards, and draws again on a new route', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { rerender } = render(<ErrorBoundary resetKey="a"><Boom on /></ErrorBoundary>);
  expect(screen.getByRole('alert').textContent).toContain('This page could not be drawn: labels is not an object');
  expect(screen.getByRole('link', { name: 'Show the boards' }).getAttribute('href')).toBe('#/');
  rerender(<ErrorBoundary resetKey="b"><Boom on={false} /></ErrorBoundary>);
  expect(screen.getByText('drawn')).toBeTruthy();
});

// The top bar's search: from a board or a thread it searches that board; from the board list it searches every board.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { TopBar } from '../src/components/TopBar';
import type { Route } from '../src/router';

afterEach(cleanup);

const search = (route: Route) => {
  history.replaceState(null, '', '/#/');
  render(<TopBar route={route} theme="light" onToggleTheme={() => {}} onRefresh={() => {}} busy={false} locked={false} />);
  const box = screen.getByRole('searchbox');
  fireEvent.change(box, { target: { value: 'flaky test' } });
  fireEvent.submit(box.closest('form')!);
  return location.hash;
};

it('searches the board of a board page or a thread, and every board elsewhere', () => {
  expect(search({ name: 'board', board: 'alpha', repo: null, channel: null, view: 'tasks', state: null })).toBe('#/search?q=flaky+test&board=alpha');
  cleanup();
  expect(search({ name: 'thread', board: 'alpha', id: 'msg_aaaaaaaa' })).toBe('#/search?q=flaky+test&board=alpha');
  cleanup();
  expect(search({ name: 'boards' })).toBe('#/search?q=flaky+test');
  cleanup();
  expect(search({ name: 'search', q: 'x', board: null })).toBe('#/search?q=flaky+test');
});

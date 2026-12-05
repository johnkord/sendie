import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../App';
import { readInvite } from '../services/roomInvite';

vi.mock('../services/roomCredential', () => ({
  createRoomCredential: async () => ({ pin: 'ab'.repeat(32), certificate: new Uint8Array(1), privateKey: new Uint8Array(1) }),
}));

vi.mock('./index', () => ({
  ProtectedRoute: ({ children }: { children: ReactNode }) => children,
  UserHeader: () => null,
  Footer: () => null,
}));
vi.mock('../pages/AdminPage', () => ({ default: () => null }));
vi.mock('../pages/MultiPeerSessionPage', () => ({ default: () => <input aria-label="Room-local state" /> }));

const id = 'abcdefghijklmnopqr_-01';
const key = 's'.repeat(22);
const fragment = `#k=${key}&a=${'A'.repeat(43)}&h=${'ab'.repeat(32)}`;
const invite = `/v3/s/${id}${fragment}`;

function RouteObserver() {
  const location = useLocation();
  return <>
    <output data-testid="route">{location.pathname + location.search + location.hash}</output>
    <Link to={`/v3/s/${'b'.repeat(22)}${fragment}`}>Second room</Link>
  </>;
}
function open(path: string) {
  render(<MemoryRouter initialEntries={[path]}>
    <App /><RouteObserver />
  </MemoryRouter>);
}

afterEach(() => vi.unstubAllGlobals());

it('creates the host pin and browser-only bearer locally, not in a server request', async () => {
  const create = vi.fn().mockResolvedValue(Response.json({ protocolVersion: 3, id, secret: key }, { status: 201 }));
  vi.stubGlobal('fetch', create);
  open('/');
  fireEvent.click(screen.getByRole('button', { name: 'Create new session' }));
  await screen.findByLabelText('Room-local state');
  expect(create).toHaveBeenCalledExactlyOnceWith('/api/v3/sessions', { method: 'POST' });
  const url = new URL(screen.getByTestId('route').textContent!, window.location.origin);
  expect(url.pathname).toBe(`/v3/s/${id}`);
  expect(readInvite(url.hash)).toEqual({ admission: key, hostPin: 'ab'.repeat(32), bearer: expect.stringMatching(/^[\w-]{43}$/) });
});

it('accepts only a complete same-origin current invite, without an HTTP lookup', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  open('/');
  const input = screen.getByLabelText('Sendie invite link');
  const join = screen.getByRole('button', { name: 'Join session' });
  for (const invalid of [`/s/${id}#k=${key}`, `/v2/s/${id}#k=${key}`, id, `/v3/s/${id}#k=${key}`, `https://other.example${invite}`]) {
    fireEvent.change(input, { target: { value: invalid } });
    fireEvent.click(join);
    expect(screen.queryByLabelText('Room-local state')).not.toBeInTheDocument();
    expect(screen.getByTestId('route').textContent).toBe('/');
  }
  fireEvent.change(input, { target: { value: window.location.origin + invite } });
  fireEvent.click(join);
  await screen.findByLabelText('Room-local state');
  expect(screen.getByTestId('route')).toHaveTextContent(invite);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['/s/', '/v2/s/'])('expires a direct %s link without mounting a room or retaining its fragment', async prefix => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  open(`${prefix}${id}#k=${key}`);
  expect(await screen.findByRole('heading', { name: 'This invitation has expired' })).toBeInTheDocument();
  expect(screen.getByTestId('route').textContent).toBe(`${prefix}${id}`);
  expect(screen.queryByLabelText('Room-local state')).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['/v3/s', `/v3/s/${id}`])('does not initialize an incomplete room route: %s', path => {
  open(path);
  expect(screen.getByRole('heading', { name: 'This invitation is incomplete' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Room-local state')).not.toBeInTheDocument();
});

it('remounts room-local state when the ID changes without a page reload', () => {
  open(invite);
  const first = screen.getByLabelText('Room-local state');
  fireEvent.change(first, { target: { value: 'must stay in first room' } });
  fireEvent.click(screen.getByRole('link', { name: 'Second room' }));
  const second = screen.getByLabelText('Room-local state');
  expect(second).not.toBe(first);
  expect(second).toHaveValue('');
});

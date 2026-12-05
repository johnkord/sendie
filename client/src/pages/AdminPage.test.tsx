import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import AdminPage from './AdminPage';

vi.mock('../services', () => import('../services/AuthService'));
afterEach(() => vi.unstubAllGlobals());

it('only offers to remove runtime grants and leaves them visible when saving fails', async () => {
  const admin = '100000000000000001';
  const seed = '100000000000000002';
  const runtime = '100000000000000003';
  const list = {
    admins: [admin],
    users: [admin, seed, runtime].map(discordUserId => ({
      discordUserId,
      addedAt: '2025-01-01T00:00:00Z',
      addedByAdminId: discordUserId === runtime ? admin : 'config',
      canRemove: discordUserId === runtime,
    })),
  };
  const error = 'The allow-list could not be saved. Access was not changed.';
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json({ error }, { status: 503 }))
    .mockResolvedValueOnce(new Response('<html>proxy detail</html>', { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('confirm', () => true);
  render(<MemoryRouter><AdminPage /></MemoryRouter>);

  for (const id of [admin, seed]) {
    const row = await screen.findByRole('row', { name: new RegExp(`^${id}`) });
    expect(within(row).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    expect(within(row).getByText(/managed by configuration/i)).toBeInTheDocument();
  }
  const runtimeRow = screen.getByRole('row', { name: new RegExp(`^${runtime}`) });
  fireEvent.click(within(runtimeRow).getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText(error)).toBeInTheDocument();
  expect(fetch).toHaveBeenLastCalledWith(`/api/admin/users/${runtime}`, { method: 'DELETE' });
  expect(runtimeRow).toBeInTheDocument();
  expect(screen.queryByText(/removed from allow-list/i)).not.toBeInTheDocument();

  const newUser = '100000000000000004';
  fireEvent.change(screen.getByRole('textbox'), { target: { value: newUser } });
  fireEvent.click(screen.getByRole('button', { name: 'Add User' }));
  expect(await screen.findByText(/could not confirm the addition/i)).toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue(newUser);
  expect(screen.queryByText(/proxy detail|added to allow-list/i)).not.toBeInTheDocument();
});

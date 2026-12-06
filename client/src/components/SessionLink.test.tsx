import { expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SessionLink } from './SessionLink';

it('copies exactly the displayed private invitation, including after revocation', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const link = (b: string) => `${location.origin}/v3/s/${'r'.repeat(22)}#k=${'s'.repeat(22)}&a=${b}&h=${'ab'.repeat(32)}`;
  const first = link('A'.repeat(43)), second = link('E'.repeat(43));
  const { rerender } = render(<SessionLink shareUrl={first}/>);
  expect(screen.getByRole('textbox')).toHaveValue(first);
  fireEvent.click(screen.getByText('Copy'));
  await screen.findByText('✓');
  rerender(<SessionLink shareUrl={second}/>);
  fireEvent.click(screen.getByText('Copy'));
  await screen.findByText('✓');
  expect(writeText.mock.calls).toEqual([[first], [second]]);
});

it('shares only the displayed invite and leaves Copy available on cancellation', async () => {
  const share = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
  Object.defineProperty(navigator, 'share', { configurable: true, value: share });
  try {
    const { rerender } = render(<SessionLink shareUrl="https://room.invalid/#old" />);
    rerender(<SessionLink shareUrl="https://room.invalid/#current" />);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await vi.waitFor(() => expect(share).toHaveBeenCalledWith({ url: 'https://room.invalid/#current' }));
    expect(screen.getByRole('button', { name: 'Copy' })).toBeVisible();
    expect(screen.queryByText(/manually/)).toBeNull();
  } finally { Reflect.deleteProperty(navigator, 'share'); }
});

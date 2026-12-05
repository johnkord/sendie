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

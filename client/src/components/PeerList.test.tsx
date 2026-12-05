import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { PeerConnectionState } from '../types';
import { PeerList } from './PeerList';

it('does not ask anyone to type a code and only labels an admitted channel as encrypted', () => {
  const peer: PeerConnectionState = { peerId: 'guest', status: 'connected', verification: 'pending',
    safetyCode: null, dataChannelOpen: false, friendlyName: null, cameraState: null, voiceState: null, screenState: null };
  const { rerender } = render(<PeerList peers={new Map([['guest', peer]])}/>);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByTestId('peer-confirmed')).not.toBeInTheDocument();
  rerender(<PeerList peers={new Map([['guest', { ...peer, dataChannelOpen: true, verification: 'verified', safetyCode: 'a'.repeat(64) }]])}/>);
  expect(screen.getByTestId('peer-confirmed')).toHaveTextContent('Encrypted · joined by invite');
  expect(screen.getByText(/Compare safety code/)).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

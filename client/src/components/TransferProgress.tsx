import type { FileRecipientStatus, FileTransferState } from '../types';
import { formatFileSize, formatSpeed, calculateETA, calculateProgress, getFileIcon } from '../utils/formatters';

interface TransferProgressProps {
  transfer: FileTransferState;
  onCancel?: () => void;
}

const deliveryLabels: Record<FileRecipientStatus, string> = {
  offered: 'Awaiting consent', sending: 'Sending', 'awaiting-receipt': 'Waiting for receipt',
  failed: 'Not delivered', declined: 'Declined', cancelled: 'Cancelled', received: 'Received in browser', persisted: 'Saved to file',
};

export function TransferProgress({ transfer, onCancel }: TransferProgressProps) {
  const progress = transfer.status === 'completed' ? 100 : calculateProgress(transfer.bytesTransferred, transfer.fileSize);
  const eta = calculateETA(transfer.bytesTransferred, transfer.fileSize, transfer.speed);
  const icon = getFileIcon(transfer.fileType);
  
  const isActive = transfer.status === 'transferring' || transfer.status === 'pending';
  const isComplete = transfer.status === 'completed';
  const isFailed = transfer.status === 'failed' || transfer.status === 'cancelled' || transfer.status === 'error';

  return (
    <div data-testid="file-transfer" className={`
      rounded-xl p-4 border bg-slate-900/40
      ${isComplete ? 'border-emerald-500/30' : isFailed ? 'border-red-500/30' : 'border-slate-700/50'}
    `}>
      <div className="flex items-start gap-3">
        <span className="text-2xl" aria-hidden>{icon}</span>
        
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium text-white truncate" title={transfer.fileName}>
              {transfer.fileName}
            </h3>
            <span className={`
              text-xs px-2 py-0.5 rounded-full
              ${transfer.direction === 'send' ? 'bg-blue-500/15 text-blue-300' : 'bg-purple-500/15 text-purple-300'}
            `}>
              {transfer.direction === 'send' ? '↑ Sending' : '↓ Receiving'}
            </span>
          </div>
          
          <p className="text-sm text-slate-400 mt-1">
            {formatFileSize(transfer.bytesTransferred)} / {formatFileSize(transfer.fileSize)}
            {isActive && transfer.speed > 0 && (
              <span className="ml-2">· {formatSpeed(transfer.speed)}</span>
            )}
            {isActive && (
              <span className="ml-2">· ETA: {eta}</span>
            )}
          </p>

          {/* Progress bar */}
          <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`
                h-full transition-all duration-300
                ${isComplete ? 'bg-emerald-500' : isFailed ? 'bg-red-500' : 'bg-purple-500'}
              `}
              style={{ width: `${progress}%` }}
            />
          </div>

          <div className="flex items-center justify-between mt-2">
            <span className={`
              text-sm
              ${isComplete ? 'text-emerald-400' : isFailed ? 'text-red-400' : 'text-slate-400'}
            `}>
              {isComplete && '✓ Complete'}
              {isFailed && (transfer.status === 'cancelled' ? '✕ Cancelled' : '✕ Failed')}
              {isActive && `${progress}%`}
            </span>

            {isActive && onCancel && (
              <button
                onClick={onCancel}
                className="text-sm text-slate-400 hover:text-red-400 transition-colors"
                title="Cancel this file transfer"
              >
                Cancel
              </button>
            )}
          </div>

          {transfer.recipients && <ul aria-label="Recipient delivery" className="mt-2 text-xs text-slate-300">
            {Object.entries(transfer.recipients).map(([id, delivery]) =>
              <li key={id}>Peer {id.slice(0, 8)}: {deliveryLabels[delivery]}</li>)}
          </ul>}
          {isComplete && transfer.direction === 'receive' && transfer.delivery &&
            <p className="text-xs text-slate-300">{deliveryLabels[transfer.delivery]}</p>}
          {isFailed && transfer.errorMessage && (
            <p className="mt-2 text-xs text-red-300/90 whitespace-pre-wrap break-words">
              {transfer.errorMessage}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

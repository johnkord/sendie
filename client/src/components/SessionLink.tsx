import { useState, useCallback } from 'react';

interface SessionLinkProps {
  shareUrl: string;
}

export function SessionLink({ shareUrl }: SessionLinkProps) {
  const [copiedLink, setCopiedLink] = useState<string | null>(null);

  const [failedLink, setFailedLink] = useState<string | null>(null);
  const canShare = typeof navigator.share === 'function' &&
    (!navigator.canShare || navigator.canShare({ url: shareUrl }));
  async function shareInvite() {
    setFailedLink(null);
    try { await navigator.share({ url: shareUrl }); }
    catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) setFailedLink(shareUrl);
    }
  }
  const copied = copiedLink === shareUrl;

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedLink(shareUrl);
      setFailedLink(null);
      setTimeout(() => setCopiedLink(current => current === shareUrl ? null : current), 2000);
    } catch {
      setFailedLink(shareUrl);
    }
  }, [shareUrl]);

  return (
    <div className="rounded-xl border border-slate-700/50 bg-slate-900/40 p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500 mb-2">
        Invite link
      </p>
      <p className="text-xs text-slate-400 mb-2">Anyone with this link can join and receive active shares. Share it privately and keep the original host tab open.</p>
      <div className="flex items-stretch gap-2">
        <input
          type="text"
          value={shareUrl}
          readOnly
          className="flex-1 min-w-0 bg-slate-950/60 border border-slate-700 rounded-md px-3 py-1.5 text-slate-200 text-xs font-mono focus:outline-none focus:border-purple-500"
          onClick={(e) => e.currentTarget.select()}
          title="Click to select, then copy"
        />
        {canShare && <button type="button" className="px-3 rounded-md text-sm text-white bg-purple-600"
          onClick={shareInvite}>Share</button>}
        <button
          onClick={handleCopy}
          className={`
            shrink-0 px-3 py-1.5 rounded-md text-sm font-medium transition-all
            ${copied
              ? 'bg-emerald-600 text-white'
              : 'bg-purple-600 hover:bg-purple-700 text-white'
            }
          `}
          title="Copy session link to clipboard"
        >
          {copied ? '✓' : 'Copy'}
        </button>
      </div>
      {failedLink === shareUrl && <p role="status" className="mt-2 text-xs text-slate-300">Select the invite link and copy it manually.</p>}
    </div>
  );
}

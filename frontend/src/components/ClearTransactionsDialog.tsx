import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { expireApiSession, getApiAuthHeaders } from '../lib/apiSession';

type Props = {
  company: { id: string; name: string };
  apiBaseUrl: string;
  onClose: () => void;
  onCleared: () => void;
};

type Preview =
  | { status: 'loading' }
  | { status: 'ready'; token: string; counts: Record<string, number> }
  | { status: 'unavailable'; message: string; retry: boolean }
  | { status: 'done'; resetId: string };

const countLabels = new Map([
  ['sales', 'Sales and fulfillment'],
  ['purchasing', 'Purchasing and receiving'],
  ['inventory', 'Inventory transactions and stock'],
  ['finance', 'Accounting and finance transactions'],
  ['accounts', 'Chart of accounts'],
  ['service', 'Device service and warranty activity'],
]);

function isCountRecord(value: unknown): value is Record<string, number> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(count => Number.isSafeInteger(count) && count >= 0);
}

const unknownOutcome = 'The result could not be confirmed. Close this window and check the workspace and its audit history before trying again.';
const passwordClass = 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-slate-900 focus:border-slate-700 focus:outline-2 focus:outline-slate-700';
const closeClass = 'rounded-lg border border-slate-300 px-4 py-2.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';

export default function ClearTransactionsDialog({ company, apiBaseUrl, onClose, onCleared }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const executingRef = useRef(false);
  const mountedRef = useRef(false);
  const titleId = useId();
  const detailId = useId();
  const [authorization] = useState(() => getApiAuthHeaders().Authorization);
  const [preview, setPreview] = useState<Preview>({ status: 'loading' });
  const [previewRequest, setPreviewRequest] = useState(0);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `${apiBaseUrl}/companies/${encodeURIComponent(company.id)}/clear-transactions`;

  useEffect(() => {
    mountedRef.current = true;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      mountedRef.current = false;
      dialog?.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 15000);

    async function loadPreview() {
      try {
        if (!authorization || getApiAuthHeaders().Authorization !== authorization) {
          setPreview({ status: 'unavailable', message: 'Sign in as Super Admin to continue.', retry: false });
          return;
        }
        const response = await fetch(`${endpoint}/preview`, {
          method: 'POST',
          cache: 'no-store',
          headers: { Authorization: authorization, 'x-company': company.name },
          signal: controller.signal,
        });
        if (!active || getApiAuthHeaders().Authorization !== authorization) return;
        if (response.status === 401) {
          expireApiSession();
          return;
        }
        if (response.status === 403 || response.status === 404) {
          setPreview({ status: 'unavailable', message: 'This workspace is unavailable for transaction clearing. Reopen it from the organization list.', retry: false });
          return;
        }
        if (!response.ok) throw new Error('Could not load preview');
        const result = await response.json();
        if (!active || getApiAuthHeaders().Authorization !== authorization) return;
        if (result?.company !== company.name || typeof result.previewToken !== 'string' || !result.previewToken.trim() || !isCountRecord(result.counts)) {
          throw new Error('Invalid reset preview');
        }
        setPreview({ status: 'ready', counts: result.counts, token: result.previewToken });
      } catch {
        if (active) setPreview({ status: 'unavailable', message: 'Could not load a clear-transactions preview. Try again.', retry: true });
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void loadPreview();
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [authorization, company.name, endpoint, previewRequest]);

  async function clearTransactions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (executingRef.current || preview.status !== 'ready') return;
    if (!authorization || getApiAuthHeaders().Authorization !== authorization) {
      event.currentTarget.reset();
      setPreview({ status: 'unavailable', message: 'Sign in as Super Admin to continue.', retry: false });
      return;
    }

    const form = new FormData(event.currentTarget);
    const password = form.get('password');
    const confirmPassword = form.get('confirmPassword');
    event.currentTarget.reset();
    if (typeof password !== 'string' || !password || password !== confirmPassword) {
      setError('Enter your current Super Admin password twice. Both entries must match.');
      return;
    }

    executingRef.current = true;
    setExecuting(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        cache: 'no-store',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'x-company': company.name },
        body: JSON.stringify({ password, confirmPassword, previewToken: preview.token }),
        signal: AbortSignal.timeout(60000),
      });
      if (!mountedRef.current || getApiAuthHeaders().Authorization !== authorization) return;
      if (response.status === 401) {
        expireApiSession();
      } else if (response.status === 409) {
        setPreview({ status: 'unavailable', message: 'The preview is stale or linked records blocked the reset. Review a fresh preview before trying again.', retry: true });
      } else if (response.status === 404) {
        setPreview({ status: 'unavailable', message: 'This workspace is no longer available. Reopen it from the organization list.', retry: false });
      } else if (response.status === 403) {
        setError('Super Admin authorization could not be confirmed. Check your current password.');
      } else if (response.status === 429) {
        setError('Too many password attempts. Wait before trying again.');
      } else if (response.status === 400) {
        setError('The confirmation was rejected. Re-enter your current Super Admin password twice.');
      } else {
        if (!response.ok) throw new Error('Unconfirmed reset result');
        const result = await response.json();
        if (!mountedRef.current || getApiAuthHeaders().Authorization !== authorization) return;
        if (result?.company !== company.name || typeof result.resetId !== 'string' || !result.resetId.trim() || !isCountRecord(result.counts)) {
          throw new Error('Invalid reset result');
        }
        setPreview({ status: 'done', resetId: result.resetId });
        onCleared();
      }
    } catch {
      if (mountedRef.current) setPreview({ status: 'unavailable', message: unknownOutcome, retry: false });
    } finally {
      executingRef.current = false;
      if (mountedRef.current) setExecuting(false);
    }
  }

  const counts = preview.status === 'ready' ? Object.entries(preview.counts).filter(([, count]) => count > 0) : [];
  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      onCancel={event => {
        event.preventDefault();
        if (!executingRef.current) onClose();
      }}
      className="inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 shadow-2xl backdrop:bg-slate-950/50"
    >
      <section className="space-y-4 p-5 text-sm sm:p-6">
        <h2 id={titleId} className="text-xl font-bold text-slate-900">Clear transactions for {company.name}</h2>
        <p id={detailId} className="text-slate-700">
          This clears the selected workspace’s transaction history, zeros inventory quantities and customer and supplier balances, and rebuilds the standard chart of accounts. Payroll, users, and master records such as products, customers, suppliers, and warehouses are kept.
        </p>
        {preview.status === 'done' ? (
          <div>
            <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-900">Transactions cleared for {company.name}. Reset reference {preview.resetId}.</p>
            <div className="mt-4 flex justify-end">
              <button type="button" className={closeClass} onClick={onClose}>Done</button>
            </div>
          </div>
        ) : (
          <>
            <p className="rounded-lg bg-rose-50 p-3 font-semibold text-rose-900">This permanently removes the affected records and custom accounts.</p>
            {preview.status === 'loading' && <p role="status" className="text-slate-600">Loading transaction counts…</p>}
            {preview.status === 'unavailable' && <p role="alert" className="text-rose-800">{preview.message}</p>}
            {preview.status === 'ready' && (
              <>
                <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-slate-700">
                  <h3 className="font-semibold text-slate-900">Estimated records affected</h3>
                  {counts.length > 0 ? (
                    <>
                      <dl className="space-y-1">
                        {counts.map(([group, count]) => (
                          <div key={group} className="flex justify-between gap-3">
                            <dt>{countLabels.get(group) ?? group.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')}</dt>
                            <dd className="font-semibold tabular-nums">{count.toLocaleString()}</dd>
                          </div>
                        ))}
                      </dl>
                      <p className="text-xs text-slate-600">These estimates count records across the listed areas, including supporting records.</p>
                    </>
                  ) : <p>No existing transaction or account records were counted.</p>}
                </div>
                <form onSubmit={event => { void clearTransactions(event); }} className="space-y-4" aria-busy={executing}>
                  <fieldset disabled={executing} className="grid gap-3 sm:grid-cols-2">
                    <label className="block font-semibold text-slate-800">
                      Current Super Admin password
                      <input type="password" name="password" autoComplete="current-password" required className={passwordClass} />
                    </label>
                    <label className="block font-semibold text-slate-800">
                      Re-enter password
                      <input type="password" name="confirmPassword" autoComplete="off" required className={passwordClass} />
                    </label>
                  </fieldset>
                  {error && <p role="alert" className="text-rose-800">{error}</p>}
                  <div className="flex flex-wrap justify-end gap-3">
                    <button type="button" onClick={onClose} disabled={executing} className={closeClass}>Cancel</button>
                    <button type="submit" disabled={executing} className="rounded-lg bg-rose-700 px-4 py-2.5 font-semibold text-white hover:bg-rose-800 disabled:opacity-50">
                      {executing ? 'Clearing transactions…' : 'Clear transactions'}
                    </button>
                  </div>
                </form>
              </>
            )}
            {preview.status !== 'ready' && (
              <div className="flex flex-wrap justify-end gap-3">
                <button type="button" onClick={onClose} className={closeClass}>Close</button>
                {preview.status === 'unavailable' && preview.retry && (
                  <button
                    type="button"
                    className={closeClass}
                    onClick={() => {
                      setPreview({ status: 'loading' });
                      setPreviewRequest(request => request + 1);
                    }}
                  >
                    Refresh preview
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </dialog>
  );
}

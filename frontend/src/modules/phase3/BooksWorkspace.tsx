import { useRef, useState } from "react";
import * as XLSX from "xlsx";
import { DataTable, Field, Form, Notice, Panel, PartySelect } from "./shared";
import {
  asObject,
  asRows,
  date,
  formValue,
  input,
  journalTotals,
  money,
  phase3Request,
  primary,
  secondary,
  today,
  usePhase3Data,
} from "./api";
import type { JsonRow } from "./api";
import FinancialReports, { ReportMoney } from "./FinancialReports";
import CashFlowWorkspace from "./CashFlowWorkspace";
import InventoryReconciliation from "./InventoryReconciliation";
import { downloadJournal, printJournal } from "./journalExport";
import AuditLog from "./AuditLog";
import { accountHierarchy } from "./accountHierarchy";

type Account = {
  id: string;
  code: string;
  name: string;
  type: string;
  active: boolean;
  parentAccountId?: string | null;
  description?: string | null;
  note?: string | null;
  deleteAction?: "DELETE" | "ARCHIVE" | "BLOCKED";
};
type ChartAccount = ReturnType<typeof accountHierarchy<Account>>[number];
type AccountEditor = { account?: ChartAccount; parent?: ChartAccount };
const accountTypes = {
  ASSET: "Asset",
  LIABILITY: "Liability",
  EQUITY: "Equity",
  REVENUE: "Revenue",
  EXPENSE: "Expense",
};
const maxAccountLevels = 5;

function LedgerAccountEditor({
  editor, accounts, busy, error, save, close,
}: {
  editor: AccountEditor;
  accounts: ChartAccount[];
  busy: boolean;
  error?: string;
  save: (body: unknown) => Promise<boolean>;
  close: () => void;
}) {
  const { account, parent } = editor;
  const [draft, setDraft] = useState({
    code: account?.code ?? "",
    name: account?.name ?? "",
    type: account?.type ?? parent?.type ?? "ASSET",
    parentAccountId: account?.parentAccountId ?? parent?.id ?? "",
    description: account?.description ?? "",
    note: account?.note ?? "",
  });
  const [isSubaccount, setIsSubaccount] = useState(Boolean(draft.parentAccountId));
  const update = (field: keyof typeof draft, value: string) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
  };
  const subtreeHeight = account ? accounts.reduce((height, row) =>
    row.ancestorIds.includes(account.id) ? Math.max(height, row.depth - account.depth) : height, 0,
  ) : 0;
  const parentOptions = accounts.filter((row) =>
    row.active && row.type === draft.type && row.id !== account?.id &&
    (!account || !row.ancestorIds.includes(account.id)) &&
    row.depth + 2 + subtreeHeight <= maxAccountLevels,
  );
  const selectedParent = parentOptions.find(({ id }) => id === draft.parentAccountId);
  const parentIsValid = !isSubaccount || !!selectedParent;

  return (
    <form className="mb-5 space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4" aria-labelledby="ledger-account-editor-title" onSubmit={async (event) => {
      event.preventDefault();
      if (busy || !parentIsValid) return;
      const saveAnother = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "new";
      const details = {
        name: draft.name.trim(),
        parentAccountId: isSubaccount ? draft.parentAccountId : null,
        description: draft.description.trim() || null,
        note: draft.note.trim() || null,
      };
      const ok = await save(account ? details : { ...details, code: draft.code.trim(), type: draft.type });
      if (!ok) return;
      if (saveAnother) setDraft((previous) => ({ ...previous, code: "", name: "", description: "", note: "" }));
      else close();
    }}>
      <h3 id="ledger-account-editor-title" className="text-base font-semibold text-slate-900">{account ? "Edit ledger account" : parent ? "New subaccount" : "New ledger account"}</h3>
      <Notice error={error} />
      <fieldset disabled={busy} className="space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Account code">
            <input required autoFocus={!account} readOnly={!!account} maxLength={30} className={input} value={draft.code} onChange={(event) => update("code", event.target.value)} />
          </Field>
          <Field label="Account name">
            <input required autoFocus={!!account} maxLength={200} className={input} value={draft.name} onChange={(event) => update("name", event.target.value)} />
          </Field>
          <Field label="Account type">
            <select disabled={!!account} className={input} value={draft.type} onChange={(event) => {
              const type = event.target.value;
              setDraft((previous) => ({ ...previous, type, parentAccountId: "" }));
            }}>
              {Object.entries(accountTypes).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
            </select>
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
          <input type="checkbox" checked={isSubaccount} onChange={(event) => setIsSubaccount(event.target.checked)} />
          Subaccount of
        </label>
        {isSubaccount && (
          <div className="space-y-1 md:max-w-xl">
            <Field label="Parent account">
              <select required className={input} value={selectedParent?.id ?? ""} onChange={(event) => update("parentAccountId", event.target.value)}>
                <option value="">Select parent account</option>
                {parentOptions.map((row) => <option key={row.id} value={row.id}>{row.code} · {row.accountPath}</option>)}
              </select>
            </Field>
            <p className="text-xs text-slate-600">{parentOptions.length ? "Choose an active account of the same type." : "No eligible parent accounts are available for this account type and level."}</p>
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Description (optional)"><textarea rows={2} maxLength={2000} className={input} value={draft.description} onChange={(event) => update("description", event.target.value)} /></Field>
          <Field label="Note (optional)"><textarea rows={2} maxLength={2000} className={input} value={draft.note} onChange={(event) => update("note", event.target.value)} /></Field>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={primary} disabled={!parentIsValid}>Save &amp; Close</button>
          {!account && <button type="submit" value="new" className={secondary} disabled={!parentIsValid}>Save &amp; New</button>}
          <button type="button" className={secondary} onClick={close}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}
type Entry = {
  id: string;
  accountId: string;
  debit: string;
  credit: string;
  memo?: string | null;
  account?: Account;
  statementLine?: { id: string; reconciliationId: string } | null;
};
type Journal = {
  id: string;
  number: string;
  date: string;
  memo: string;
  entries: Entry[];
  canCorrect?: boolean;
  corrects?: string;
  correctedBy?: string;
  reverses?: string;
};
type JournalLine = { code: string; debit: string; credit: string; memo: string; accountQuery?: string };
type JournalCorrection = { reversal: string; journal: Journal };
type BankEntry = Entry & { journal: string; memo: string; date: string };
type StatementLine = {
  id: string;
  date: string;
  reference: string;
  description: string;
  amount: string;
  ledgerEntryId?: string;
};
type Reconciliation = {
  id: string;
  number: string;
  accountId: string;
  statementDate: string;
  openingBalance: string;
  closingBalance: string;
  status: string;
  lines: StatementLine[];
};
type Books = {
  accounts: Account[];
  journals: Journal[];
  mappings: JsonRow[];
  reconciliations: Reconciliation[];
  trialBalance: unknown;
  mappingSources?: Record<
    string,
    { id: string | number; name: string; sku?: string; code?: string }[]
  >;
};
type ImportedLine = {
  date: string;
  reference: string;
  description: string;
  amount: string;
};

const ledgerSections = {
  accounts: "Chart of accounts",
  journals: "Balanced journal entries",
  history: "General ledger · journal history",
  balance: "Trial balance",
};
const defaultLedgerOrder = Object.keys(ledgerSections);
const initialJournalLines: JournalLine[] = [
  { code: "1000", debit: "", credit: "", memo: "" },
  { code: "3000", debit: "", credit: "", memo: "" },
];

function creditToBalance(line: JournalLine, totals: ReturnType<typeof journalTotals>) {
  if (!totals || Number(line.debit) !== 0) return null;
  const value = journalTotals([
    { debit: totals.debit, credit: totals.credit },
    { debit: line.credit, credit: "" },
  ])?.difference;
  return value && /^\d{1,16}\.\d{2}$/.test(value) && value !== "0.00" ? value : null;
}

function savedLedgerOrder(storageKey: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Array.isArray(saved)) {
      const known = saved.filter((id): id is string => defaultLedgerOrder.includes(id));
      return [...new Set([...known, ...defaultLedgerOrder])];
    }
  } catch {
    // The layout can still be rearranged when browser storage is unavailable.
  }
  return defaultLedgerOrder;
}

function ReconciliationForm({
  accounts,
  busy,
  submit,
}: {
  accounts: ChartAccount[];
  busy: boolean;
  submit: (body: unknown) => Promise<boolean>;
}) {
  const [lines, setLines] = useState<ImportedLine[]>([]);
  const [error, setError] = useState("");
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), {
        type: "array",
        raw: false,
        cellDates: false,
      });
      const records = XLSX.utils.sheet_to_json<Record<string, unknown>>(
        workbook.Sheets[workbook.SheetNames[0]],
        { raw: false, defval: "" },
      );
      if (!records.length || records.length > 1000)
        throw new Error("The statement must contain 1–1,000 transaction rows.");
      const imported = records.map((record, index) => {
        const normalized = Object.fromEntries(
          Object.entries(record).map(([key, value]) => [
            key.trim().toLowerCase(),
            String(value).trim(),
          ]),
        );
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(normalized.date) ||
          !/^-?\d+(\.\d{1,2})?$/.test(normalized.amount || "")
        )
          throw new Error(
            `Row ${index + 2}: use Date YYYY-MM-DD and a signed Amount with up to two decimals.`,
          );
        return {
          date: normalized.date,
          reference: normalized.reference || "",
          description: normalized.description || "",
          amount: normalized.amount,
        };
      });
      setLines(imported);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Could not read the statement.",
      );
    }
  };
  return (
    <Form
      title="Import bank statement and start reconciliation"
      disabled={busy}
      onSubmit={async (form) => {
        if (!lines.length) {
          setError("Import or add at least one statement transaction.");
          return;
        }
        await submit({
          accountId: formValue(form, "accountId"),
          statementDate: formValue(form, "statementDate"),
          openingBalance: formValue(form, "openingBalance"),
          closingBalance: formValue(form, "closingBalance"),
          lines,
        });
      }}
    >
      <div className="grid gap-4 md:grid-cols-4">
        <Field label="Bank ledger account">
          <select required name="accountId" className={input}>
            <option value="">Select account</option>
            {accounts
              .filter((account) => account.type === "ASSET")
              .map((account) => (
                <option key={account.id} value={account.id}>
                  {account.code} · {account.accountPath}
                </option>
              ))}
          </select>
        </Field>
        <Field label="Statement date">
          <input
            required
            name="statementDate"
            type="date"
            defaultValue={today()}
            className={input}
          />
        </Field>
        <Field label="Opening balance (PHP)">
          <input
            required
            name="openingBalance"
            type="number"
            step="0.01"
            className={input}
          />
        </Field>
        <Field label="Closing balance (PHP)">
          <input
            required
            name="closingBalance"
            type="number"
            step="0.01"
            className={input}
          />
        </Field>
      </div>
      <Field label="Statement CSV / Excel file">
        <input
          type="file"
          accept=".csv,.xlsx,.xls"
          className={input}
          onChange={(event) => void importFile(event.target.files?.[0])}
        />
      </Field>
      <p className="text-xs text-slate-500">
        Columns: Date (YYYY-MM-DD), Reference, Description, Amount. Deposits are
        positive; withdrawals are negative. Importing previews transactions
        before saving.
      </p>
      <Notice error={error} />
      {lines.map((line, index) => (
        <div className="grid gap-2 sm:grid-cols-5" key={index}>
          {(["date", "reference", "description", "amount"] as const).map(
            (key) => (
              <Field label={`${key} · row ${index + 1}`} key={key}>
                <input
                  required={key === "date" || key === "amount"}
                  type={
                    key === "date"
                      ? "date"
                      : key === "amount"
                        ? "number"
                        : "text"
                  }
                  step="0.01"
                  className={input}
                  value={line[key]}
                  onChange={(event) =>
                    setLines((previous) =>
                      previous.map((row, position) =>
                        position === index
                          ? { ...row, [key]: event.target.value }
                          : row,
                      ),
                    )
                  }
                />
              </Field>
            ),
          )}
          <button
            type="button"
            className={`${secondary} self-end`}
            onClick={() =>
              setLines((previous) =>
                previous.filter((_, position) => position !== index),
              )
            }
          >
            Remove row
          </button>
        </div>
      ))}
      <button
        type="button"
        className={secondary}
        onClick={() =>
          setLines((previous) => [
            ...previous,
            { date: today(), reference: "", description: "", amount: "" },
          ])
        }
      >
        Add transaction
      </button>
    </Form>
  );
}

export default function BooksWorkspace({
  api,
  company,
  layoutUser = "",
  canWrite,
  canManageAccounts,
  canReconcileInventory = false,
}: {
  api: string;
  company: string;
  layoutUser?: string;
  canWrite: boolean;
  canManageAccounts: boolean;
  canReconcileInventory?: boolean;
}) {
  const state = usePhase3Data<Books>(api, company, "/books");
  const [tab, setTab] = useState("ledger");
  const [showArchived, setShowArchived] = useState(false);
  const [accountEditor, setAccountEditor] = useState<AccountEditor | null>(null);
  const [mappingKind, setMappingKind] = useState("ITEM");
  const [bankEntries, setBankEntries] = useState<Record<string, BankEntry[]>>(
    {},
  );
  const [bankCursors, setBankCursors] = useState<Record<string, string | null>>(
    {},
  );
  const [loadingBank, setLoadingBank] = useState("");
  const [bankError, setBankError] = useState("");
  const [postingLines, setPostingLines] = useState(initialJournalLines);
  const [postingDate, setPostingDate] = useState(today);
  const [postingMemo, setPostingMemo] = useState("");
  const [journalEdit, setJournalEdit] = useState<{ journal: Journal; memo: string; lines: JournalLine[] } | null>(null);
  const [journalEditNotice, setJournalEditNotice] = useState("");
  const journalForm = useRef<HTMLDivElement>(null);
  const lines = journalEdit?.lines ?? postingLines;
  const setLines = (update: (previous: JournalLine[]) => JournalLine[]) => {
    if (journalEdit) {
      setJournalEdit((previous) => previous && { ...previous, lines: update(previous.lines) });
    } else {
      setPostingLines(update);
    }
  };
  const journalSubmission = useRef<{ signature: string; key: string } | null>(null);
  const [latestJournal, setLatestJournal] = useState<Journal | null>(null);
  const [journalOutputError, setJournalOutputError] = useState<{ id: string; message: string } | null>(null);
  const layoutStorageKey = `olten:books-layout:v1:${JSON.stringify([company, layoutUser])}`;
  const [ledgerOrder, setLedgerOrder] = useState(() => savedLedgerOrder(layoutStorageKey));
  const [editingLayout, setEditingLayout] = useState(false);
  const [selectedMatches, setSelectedMatches] = useState<
    Record<string, string>
  >({});
  const data = state.data;
  const chartAccounts = accountHierarchy(data?.accounts ?? []);
  const chartById = new Map(chartAccounts.map((account) => [account.id, account]));
  const activeAccounts = chartAccounts.filter((account) => account.active !== false);
  const archivedAccounts = chartAccounts.filter((account) => account.active === false);
  const totals = journalTotals(lines);
  const editJournal = (journal: Journal) => {
    setJournalEditNotice("");
    setJournalEdit({
      journal,
      memo: journal.memo,
      lines: journal.entries.map((entry) => ({
        code: entry.account?.code ?? "",
        debit: Number(entry.debit) > 0 ? entry.debit : "",
        credit: Number(entry.credit) > 0 ? entry.credit : "",
        memo: entry.memo ?? "",
      })),
    });
    const editor = journalForm.current?.querySelector("details");
    if (editor) {
      editor.open = true;
      editor.scrollIntoView({ block: "nearest" });
      editor.querySelector("summary")?.focus({ preventScroll: true });
    }
  };
  const moveSection = (index: number, direction: -1 | 1) => {
    const position = index + direction;
    if (position < 0 || position >= ledgerOrder.length) return;
    const next = [...ledgerOrder];
    [next[index], next[position]] = [next[position], next[index]];
    setLedgerOrder(next);
    try {
      localStorage.setItem(layoutStorageKey, JSON.stringify(next));
    } catch {
      // The layout remains available for the current visit.
    }
  };
  const journals = (data?.journals ?? []).map((journal) =>
    latestJournal?.corrects === journal.number
      ? { ...journal, canCorrect: false, correctedBy: latestJournal.number }
      : journal,
  );
  const displayedJournals = latestJournal && !journals.some(({ id }) => id === latestJournal.id)
    ? [latestJournal, ...journals]
    : journals;
  const entries = journals.flatMap((journal) =>
    journal.entries.map((entry) => ({
      ...entry,
      journal: journal.number,
      memo: entry.memo ?? journal.memo,
      date: journal.date,
      correctionHistory: Boolean(journal.correctedBy || journal.reverses),
    })),
  );
  return (
    <div className="space-y-5">
      <div
        className="phase3-tabs flex flex-wrap gap-2"
        role="group"
        aria-label="Accounting sections"
      >
        {[
          ["ledger", "Accounts & journals"],
          ["mapping", "Account mappings"],
          ["reconciliation", "Bank reconciliation"],
          ["audit", "Audit log"],
          ["reports", "Financial statements"],
          ["cash-flow", "Cash flow classification"],
          ...(canReconcileInventory ? [["inventory-reconciliation", "Inventory reconciliation"]] : []),
        ].map(([id, title]) => (
          <button
            className={tab === id ? primary : secondary}
            key={id}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {title}
          </button>
        ))}
        {tab !== "audit" && <button
          className={`${secondary} ml-auto`}
          disabled={state.loading || state.busy}
          onClick={state.refresh}
        >
          Refresh
        </button>}
      </div>
      <Notice {...state} error={tab === "ledger" && accountEditor ? undefined : state.error} />
      {tab === "reports" && <FinancialReports api={api} company={company} />}
      {tab === "cash-flow" && <CashFlowWorkspace api={api} company={company} canWrite={canWrite} />}
      {tab === "inventory-reconciliation" && canReconcileInventory && <InventoryReconciliation api={api} company={company} />}
      {data && tab === "ledger" && (
        <>
          <div className="flex justify-end">
            <button type="button" className={secondary} aria-expanded={editingLayout} onClick={() => setEditingLayout(!editingLayout)}>
              {editingLayout ? "Done arranging" : "Edit layout"}
            </button>
          </div>
          {editingLayout && (
            <Panel title="Arrange account and journal sections">
              <ol className="space-y-2">
                {ledgerOrder.map((id, index) => {
                  const title = ledgerSections[id as keyof typeof ledgerSections];
                  return (
                    <li key={id} className="flex flex-wrap items-center justify-between gap-2">
                      <span>{title}</span>
                      <div className="flex gap-2">
                        <button type="button" className={secondary} aria-label={`Move ${title} up`} disabled={index === 0} onClick={() => moveSection(index, -1)}>Move up</button>
                        <button type="button" className={secondary} aria-label={`Move ${title} down`} disabled={index === ledgerOrder.length - 1} onClick={() => moveSection(index, 1)}>Move down</button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </Panel>
          )}
          {[
          <Panel
            key="accounts"
            title={ledgerSections.accounts}
            actions={
              canWrite && (
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={secondary} disabled={state.busy} onClick={() => void state.run("/books/initialize", {}, "Default accounting accounts are ready.")}>
                    Initialize standard accounts
                  </button>
                  <button type="button" className={primary} disabled={state.busy || state.loading} aria-expanded={!!accountEditor} onClick={() => {
                    setShowArchived(false);
                    setAccountEditor({});
                  }}>
                    Add ledger account
                  </button>
                </div>
              )
            }
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <p className="max-w-3xl text-sm text-slate-500">
                Only a Super Admin can delete accounts. Unused accounts are removed;
                accounts with history are archived and remain in reports. Archived
                accounts must be restored before new postings use them. Deleted
                standard accounts may be recreated when needed for posting.
              </p>
              <button
                type="button"
                className={secondary}
                aria-pressed={showArchived}
                onClick={() => setShowArchived((previous) => !previous)}
              >
                {showArchived ? "Show active accounts" : `Show archived accounts (${archivedAccounts.length})`}
              </button>
            </div>
            {canWrite && accountEditor && (
              <LedgerAccountEditor
                key={accountEditor.account?.id ?? `new-${accountEditor.parent?.id ?? "root"}`}
                editor={accountEditor}
                accounts={chartAccounts}
                busy={state.busy || state.loading}
                error={state.error}
                close={() => setAccountEditor(null)}
                save={(body) => accountEditor.account
                  ? state.run(`/books/accounts/${encodeURIComponent(accountEditor.account.id)}`, body, "Ledger account updated.", "PATCH")
                  : state.run("/books/accounts", body, "Ledger account created.")}
              />
            )}
            <DataTable
              rows={(showArchived ? archivedAccounts : activeAccounts).map((account) => ({
                ...account,
                name: account.accountPath,
                status: account.active === false ? "Archived" : "Active",
              }))}
              columns={["code", "name", "type", "status"]}
              searchLabel="Search accounts"
              renderCell={(row, column) => {
                const account = chartById.get(String(row.id));
                if (column !== "name" || !account) return undefined;
                return (
                  <div style={{ paddingInlineStart: account.depth * 16 }} title={account.accountPath}>
                    {account.depth > 0 && <span aria-hidden="true" className="mr-2 text-slate-500">↳</span>}
                    {account.name}
                    {account.description && <div className="mt-1 text-xs text-slate-600">{account.description}</div>}
                    {showArchived && account.parentAccountId && <div className="mt-1 text-xs text-slate-600">{account.accountPath}</div>}
                  </div>
                );
              }}
              actions={
                canWrite || canManageAccounts
                  ? (row) => {
                      const account = chartById.get(String(row.id));
                      if (!account) return null;
                      const blockedByChildren = account.active && account.deleteAction === "BLOCKED";
                      const requiresParentRestore = !account.active && !!account.parentAccountId && chartById.get(account.parentAccountId)?.active !== true;
                      return (
                      <div className="flex flex-wrap items-center gap-2">
                        {canWrite && account.active && (
                          <>
                            <button type="button" className={secondary} aria-label={`Edit account ${account.code} ${account.name}`} disabled={state.busy || state.loading} onClick={() => setAccountEditor({ account })}>Edit</button>
                            {account.depth < maxAccountLevels - 1 && <button type="button" className={secondary} aria-label={`Add subaccount under ${account.code} ${account.name}`} disabled={state.busy || state.loading} onClick={() => setAccountEditor({ parent: account })}>Add subaccount</button>}
                          </>
                        )}
                        {canManageAccounts && (
                        <button
                          type="button"
                          className={`${secondary} text-rose-700`}
                          aria-label={`${account.active === false ? "Restore" : "Delete"} account ${account.code} ${account.name}`}
                          disabled={state.busy || state.loading || blockedByChildren || requiresParentRestore}
                          onClick={() => {
                            if (account.active === false) {
                              void state.run(
                                `/books/accounts/${encodeURIComponent(String(account.id))}/restore`,
                                {},
                                "Ledger account restored.",
                              );
                              return;
                            }
                            if (
                              window.confirm(
                                `Delete account ${account.code} · ${account.name}? Accounts with linked history are archived and retain their balances and audit trail. Unused accounts are permanently removed. Restore archived accounts before new postings or loading bank matching candidates.`,
                              )
                            )
                              void state.run(
                                `/books/accounts/${encodeURIComponent(String(account.id))}`,
                                undefined,
                                "Account removed from the active chart. Any linked history has been preserved.",
                                "DELETE",
                              );
                          }}
                        >
                          {account.active === false ? "Restore" : "Delete"}
                        </button>
                        )}
                        {canManageAccounts && blockedByChildren && <p className="basis-full text-xs text-slate-600">Move or archive active subaccounts first.</p>}
                        {canManageAccounts && account.active && account.deleteAction === "ARCHIVE" && <p className="basis-full text-xs text-slate-500">This account will be archived with its history.</p>}
                        {canManageAccounts && requiresParentRestore && <p className="basis-full text-xs text-slate-600">Restore the parent account first.</p>}
                      </div>
                      );
                    }
                  : undefined
              }
            />
          </Panel>,
          <Panel key="journals" title={ledgerSections.journals}>
            <Notice notice={journalEditNotice} />
            {canWrite && (
              <div ref={journalForm}>
              <Form
                title={journalEdit ? `Edit ${journalEdit.journal.number}` : "Post manual journal"}
                disabled={state.busy}
                button={journalEdit ? "Post correction" : "Post balanced journal"}
                onSubmit={async (form) => {
                  const details = {
                    memo: formValue(form, "memo"),
                    lines: lines.map(({ code, debit, credit, memo }) => ({
                      code, memo,
                      debit: debit || "0",
                      credit: credit || "0",
                    })),
                  };
                  if (journalEdit) {
                    await state.run<JournalCorrection>(
                      `/books/journals/${encodeURIComponent(journalEdit.journal.id)}`,
                      details,
                      "",
                      "PATCH",
                      (result) => {
                        setLatestJournal(result.journal);
                        setJournalEditNotice(`${journalEdit.journal.number} was corrected. Reversal ${result.reversal}. Replacement ${result.journal.number}.`);
                        setJournalEdit(null);
                      },
                    );
                    return;
                  }
                  const posting = { ...details, date: formValue(form, "date") };
                  const signature = JSON.stringify(posting);
                  if (journalSubmission.current?.signature !== signature) {
                    journalSubmission.current = { signature, key: crypto.randomUUID() };
                  }
                  const ok = await state.run<Journal>(
                    "/books/journals",
                    { ...posting, submissionKey: journalSubmission.current.key },
                    "Balanced journal posted.",
                    "POST",
                    setLatestJournal,
                  );
                  if (ok) {
                    journalSubmission.current = null;
                    form.reset();
                    setPostingDate(today());
                    setPostingMemo("");
                    setPostingLines(initialJournalLines);
                  }
                }}
              >
                <div className="grid gap-4 md:grid-cols-3">
                  {journalEdit ? (
                    <div className="text-sm text-slate-600">
                      <p className="font-medium">Journal date</p>
                      <p className="mt-2">{date(journalEdit.journal.date)}</p>
                    </div>
                  ) : <Field label="Journal date">
                    <input
                      required
                      name="date"
                      type="date"
                      value={postingDate}
                      onChange={(event) => setPostingDate(event.target.value)}
                      className={input}
                    />
                  </Field>}
                  <Field label="Journal description">
                    <input required name="memo" maxLength={2000} className={input}
                      value={journalEdit?.memo ?? postingMemo}
                      onChange={(event) => {
                        const memo = event.target.value;
                        if (journalEdit) setJournalEdit((previous) => previous && { ...previous, memo });
                        else setPostingMemo(memo);
                      }} />
                  </Field>
                  <div className="text-sm text-slate-600">
                    <p className="font-medium">Journal reference</p>
                    <p className="mt-2">{journalEdit?.journal.number ?? "Assigned when posted (JRN-01-MM/DD/YYYY)"}</p>
                  </div>
                </div>
                {journalEdit && <p className="rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700">
                  Posting this correction records a reversal and a replacement on the original journal date. The original journal and all three references remain in the ledger and audit history.
                </p>}
                <p className="text-xs text-slate-600">
                  Enter a memo for each entry. The journal description is used when a line memo is blank.
                </p>
                <div className="phase3-table-scroll max-h-[28rem] overflow-auto" role="region" aria-label="Journal entry lines" tabIndex={0}>
                  <table className="phase3-table phase3-journal-table w-full min-w-[800px] text-left text-sm" aria-label="Journal entries">
                    <thead className="sticky top-0 bg-slate-100 text-xs uppercase text-slate-600">
                      <tr>
                        <th scope="col" className="px-2">#</th>
                        <th scope="col" className="px-2">Account</th>
                        <th scope="col" className="px-2 text-right">Debit (PHP)</th>
                        <th scope="col" className="px-2 text-right">Credit (PHP)</th>
                        <th scope="col" className="px-2">Memo</th>
                        <th scope="col" className="px-2">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((line, index) => {
                        const query = line.accountQuery?.trim().toLowerCase() ?? "";
                        const balanceCredit = creditToBalance(line, totals);
                        return (
                        <tr key={index}>
                          <th scope="row" className="px-2 text-slate-500">{index + 1}</th>
                          <td className="w-[32%] min-w-[220px] space-y-1">
                            <input
                              type="search"
                              aria-label={`Search accounts · line ${index + 1}`}
                              placeholder="Search by account code or name"
                              className={input}
                              value={line.accountQuery ?? ""}
                              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
                              onChange={(event) => {
                                const accountQuery = event.target.value;
                                setLines((previous) => previous.map((row, position) => position === index ? { ...row, accountQuery } : row));
                              }}
                            />
                            <select
                              required
                              aria-label={`Account · line ${index + 1}`}
                              className={input}
                              value={activeAccounts.some((account) => account.code === line.code) ? line.code : ""}
                              onChange={(event) => {
                                const code = event.target.value;
                                setLines((previous) =>
                                  previous.map((row, position) =>
                                    position === index ? { ...row, code, accountQuery: "" } : row,
                                  ),
                                );
                              }}
                            >
                              <option value="">Select account</option>
                              {activeAccounts.filter((account) =>
                                account.code === line.code || `${account.code} ${account.accountPath}`.toLowerCase().includes(query),
                              ).map((account) => (
                                <option key={account.id} value={account.code}>
                                  {account.code} · {account.accountPath}
                                </option>
                              ))}
                            </select>
                          </td>
                          {(["debit", "credit"] as const).map((key) => (
                            <td className="min-w-[120px]" key={key}>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                aria-label={`${key === "debit" ? "Debit" : "Credit"} (PHP) · line ${index + 1}`}
                                className={`${input} text-right`}
                                value={line[key]}
                                onChange={(event) =>
                                  setLines((previous) =>
                                    previous.map((row, position) =>
                                      position === index ? { ...row, [key]: event.target.value } : row,
                                    ),
                                  )
                                }
                              />
                            </td>
                          ))}
                          <td className="w-[34%] min-w-[220px]">
                            <input
                              aria-label={`Memo · line ${index + 1}`}
                              className={input}
                              maxLength={2000}
                              placeholder="Memo for this entry"
                              value={line.memo}
                              onChange={(event) =>
                                setLines((previous) =>
                                  previous.map((row, position) =>
                                    position === index ? { ...row, memo: event.target.value } : row,
                                  ),
                                )
                              }
                            />
                          </td>
                          <td>
                            <div className="flex flex-col gap-1">
                            <button
                              type="button"
                              aria-label={`${line.credit ? "Recalculate credit" : "Balance credit"} · line ${index + 1}`}
                              className={secondary}
                              disabled={balanceCredit === null}
                              onClick={() => {
                                if (balanceCredit !== null)
                                  setLines((previous) => previous.map((row, position) => position === index ? { ...row, credit: balanceCredit } : row));
                              }}
                            >
                              {line.credit ? "Recalculate credit" : "Balance credit"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove line ${index + 1}`}
                              className={secondary}
                              disabled={lines.length <= 2}
                              onClick={() => setLines((previous) => previous.filter((_, position) => position !== index))}
                            >
                              Remove
                            </button>
                            </div>
                          </td>
                        </tr>
                      ); })}
                    </tbody>
                    <tfoot className="sticky bottom-0 bg-slate-100 font-semibold">
                      <tr>
                        <th scope="row" colSpan={2} className="px-2 text-right">Totals</th>
                        <td className="text-right"><ReportMoney value={totals?.debit ?? null} /></td>
                        <td className="text-right"><ReportMoney value={totals?.credit ?? null} /></td>
                        <td colSpan={2}>
                          Difference <ReportMoney value={totals?.difference ?? null} />
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
                <button
                  type="button"
                  className={secondary}
                  disabled={lines.length >= 200}
                  onClick={() =>
                    setLines((previous) => [
                      ...previous,
                      { code: "", debit: "", credit: "", memo: "" },
                    ])
                  }
                >
                  Add journal line
                </button>
                {journalEdit && <button type="button" className={`${secondary} ml-2`} onClick={() => setJournalEdit(null)}>
                  Cancel edit
                </button>}
                <p
                  className={
                    totals?.balanced
                      ? "font-semibold text-emerald-700"
                      : "font-semibold text-rose-700"
                  }
                >
                  {totals ? totals.balanced ? "Debits and credits balance." : "Debits and credits must balance before posting." : "Enter amounts with up to two decimal places."}
                </p>
              </Form>
              </div>
            )}
            <div className="mt-5 space-y-3">
              {displayedJournals.map((journal) => {
                const rows = journal.entries.map((entry) => ({
                  ...entry,
                  account: `${entry.account?.code || ""} ${entry.account?.name || entry.accountId}`.trim(),
                  memo: entry.memo ?? journal.memo,
                }));
                const output = (action: typeof printJournal) => {
                  setJournalOutputError(null);
                  try {
                    action(company, { ...journal, entries: rows });
                  } catch (reason) {
                    setJournalOutputError({
                      id: journal.id,
                      message: reason instanceof Error ? reason.message : "Could not prepare the journal.",
                    });
                  }
                };
                const dateInReference = /^JRN-\d{2,}-\d{2}\/\d{2}\/\d{4}$/.test(journal.number);
                return (
                  <details key={journal.id} className="rounded-lg border p-3">
                    <summary className="cursor-pointer text-sm font-semibold">
                      {journal.number}{dateInReference ? "" : ` · ${date(journal.date)}`} · {journal.memo}
                    </summary>
                    <div className="my-3 flex flex-wrap gap-2">
                      {canWrite && journal.canCorrect && <button type="button" className={secondary}
                        aria-label={`Edit journal ${journal.number}`} disabled={state.busy || state.loading}
                        onClick={() => editJournal(journal)}>Edit journal</button>}
                      <button type="button" className={secondary} onClick={() => output(downloadJournal)}>Download Excel</button>
                      <button type="button" className={secondary} onClick={() => output(printJournal)}>Print journal</button>
                    </div>
                    {journal.correctedBy && <p className="mb-3 text-sm text-slate-600">Corrected by {journal.correctedBy}</p>}
                    {journal.corrects && <p className="mb-3 text-sm text-slate-600">Corrects {journal.corrects}</p>}
                    {journal.reverses && <p className="mb-3 text-sm text-slate-600">Reverses {journal.reverses}</p>}
                    {journalOutputError?.id === journal.id && <Notice error={journalOutputError.message} />}
                    <DataTable rows={rows} columns={["account", "debit", "credit", "memo"]} />
                  </details>
                );
              })}
              {!displayedJournals.length && (
                <p className="text-sm text-slate-500">No journals posted.</p>
              )}
            </div>
          </Panel>,
          <Panel key="history" title={ledgerSections.history}>
            <p className="mb-4 text-xs text-slate-500">
              Entries from the journal history currently loaded in this workspace.
            </p>
            <DataTable
              rows={entries.map((entry) => ({
                ...entry,
                date: date(entry.date),
                account: `${entry.account?.code || ""} ${entry.account?.name || entry.accountId}`,
              }))}
              columns={["date", "journal", "account", "memo", "debit", "credit"]}
              searchLabel="Search journal entries"
            />
          </Panel>,
          <Panel key="balance" title={ledgerSections.balance}>
            <DataTable
              rows={
                asRows(data.trialBalance).length
                  ? asRows(data.trialBalance)
                  : asRows(asObject(data.trialBalance).rows)
              }
              columns={["code", "name", "debit", "credit", "balance"]}
            />
          </Panel>,
          ].sort((first, second) => ledgerOrder.indexOf(String(first.key)) - ledgerOrder.indexOf(String(second.key)))}
        </>
      )}
      {data && tab === "mapping" && (
        <Panel title="Posting roles and reference mappings">
          <p className="mb-4 text-sm text-slate-500">
            Posting roles set the company defaults. Products can override sales income,
            cost of goods sold and inventory accounts for new sales invoices in the product editor.
            Payments and memos use their original source accounts. Manual journals use the accounts you select.
            ITEM, CUSTOMER, SUPPLIER and ACCOUNT links are for reference.
          </p>
          {canWrite && (
            <Form
              title="Save accounting mapping"
              disabled={state.busy}
              onSubmit={async (form) => {
                await state.run(
                  "/books/mappings",
                  {
                    kind: formValue(form, "kind"),
                    sourceId: formValue(form, "sourceId"),
                    accountId: formValue(form, "accountId"),
                  },
                  "Accounting mapping saved.",
                );
              }}
            >
              <div className="grid gap-4 md:grid-cols-3">
                <Field label="Source type">
                  <select
                    name="kind"
                    value={mappingKind}
                    onChange={(event) => setMappingKind(event.target.value)}
                    className={input}
                  >
                    {["ITEM", "CUSTOMER", "SUPPLIER", "ACCOUNT", "POSTING_ROLE"].map((kind) => (
                      <option key={kind}>{kind}</option>
                    ))}
                  </select>
                </Field>
                <Field label="ERP source record">
                  <PartySelect
                    key={mappingKind}
                    name="sourceId"
                    parties={(data.mappingSources?.[mappingKind] || []).map(
                      (source) => ({
                        id: String(source.id),
                        name: `${source.sku || source.code || ""} ${mappingKind === "ACCOUNT" ? chartById.get(String(source.id))?.accountPath ?? source.name : source.name}`.trim(),
                      }),
                    )}
                  />
                </Field>
                <Field label="Ledger account">
                  <select required name="accountId" className={input}>
                    <option value="">Select account</option>
                    {activeAccounts.map((account) => (
                      <option key={account.id} value={account.id}>
                        {account.code} · {account.accountPath}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            </Form>
          )}
          <div className="mt-5">
            <DataTable
              rows={data.mappings.map((mapping) => ({
                ...mapping,
                account: chartById.get(String(mapping.accountId))?.accountPath,
              }))}
              columns={["kind", "sourceId", "account"]}
            />
          </div>
        </Panel>
      )}
      {data && tab === "reconciliation" && (
        <>
          <Panel title="Bank reconciliation">
            <p className="mb-4 text-sm text-slate-500">
              Match each statement transaction to one unused journal entry in
              the selected bank account. The server checks exact amounts and
              statement balance before completion.
            </p>
            {canWrite && (
              <ReconciliationForm
                accounts={activeAccounts}
                busy={state.busy}
                submit={(body) =>
                  state.run(
                    "/books/reconciliations",
                    body,
                    "Statement saved. Match its transactions to ledger entries.",
                  )
                }
              />
            )}
          </Panel>
          {data.reconciliations.map((record) => (
            <Panel
              key={record.id}
              title={`${record.number} · ${record.status}`}
              actions={
                record.status === "DRAFT" &&
                canWrite && (
                  <button
                    disabled={state.busy}
                    className={primary}
                    onClick={() =>
                      void state.run(
                        `/books/reconciliations/${record.id}/complete`,
                        {},
                        "Bank reconciliation completed and locked.",
                      )
                    }
                  >
                    Complete reconciliation
                  </button>
                )
              }
            >
              <p className="mb-4 text-sm text-slate-600">
                {
                  data.accounts.find(
                    (account) => account.id === record.accountId,
                  )?.name
                }{" "}
                · {date(record.statementDate)} · Opening{" "}
                {money(record.openingBalance)} · Closing{" "}
                {money(record.closingBalance)}
              </p>
              {record.status === "DRAFT" && canWrite && (
                <div className="mb-4 space-y-2">
                  <button
                    type="button"
                    className={secondary}
                    disabled={!!loadingBank}
                    onClick={async () => {
                      setLoadingBank(record.accountId);
                      setBankError("");
                      try {
                        const cursor = bankCursors[record.accountId];
                        const result = await phase3Request<{
                          entries: (Entry & {
                            journal: {
                              number: string;
                              memo: string;
                              date: string;
                            };
                          })[];
                          nextCursor: string | null;
                        }>(
                          api,
                          company,
                          `/books/ledger-entries?accountId=${encodeURIComponent(record.accountId)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
                        );
                        setBankEntries((previous) => ({
                          ...previous,
                          [record.accountId]: [
                            ...new Map(
                              [
                                ...(previous[record.accountId] || []),
                                ...result.entries.map((entry) => ({
                                  ...entry,
                                  journal: entry.journal.number,
                                  memo: entry.memo ?? entry.journal.memo,
                                  date: entry.journal.date,
                                })),
                              ].map((entry) => [entry.id, entry]),
                            ).values(),
                          ],
                        }));
                        setBankCursors((previous) => ({
                          ...previous,
                          [record.accountId]: result.nextCursor,
                        }));
                      } catch (reason) {
                        setBankError(
                          reason instanceof Error
                            ? reason.message
                            : "Could not load bank ledger entries.",
                        );
                      } finally {
                        setLoadingBank("");
                      }
                    }}
                  >
                    {loadingBank === record.accountId
                      ? "Loading bank entries…"
                      : bankCursors[record.accountId]
                        ? "Load more unmatched bank entries"
                        : "Load unmatched bank entries from all history"}
                  </button>
                  <Notice error={bankError} />
                </div>
              )}
              <div className="space-y-3">
                {record.lines.map((line) => (
                  <div
                    key={line.id}
                    className="grid items-center gap-3 rounded-lg border p-3 md:grid-cols-3"
                  >
                    <div>
                      <strong>
                        {date(line.date)} · {money(line.amount)}
                      </strong>
                      <p className="text-sm text-slate-600">
                        {line.reference} · {line.description}
                      </p>
                    </div>
                    {line.ledgerEntryId ? (
                      <span className="text-sm font-semibold text-emerald-700">
                        Matched ·{" "}
                        {entries.find(
                          (entry) => entry.id === line.ledgerEntryId,
                        )?.journal || line.ledgerEntryId}
                      </span>
                    ) : record.status === "DRAFT" && canWrite ? (
                      <>
                        <Field label="Matching ledger transaction">
                          <select
                            required
                            className={input}
                            value={selectedMatches[line.id] || ""}
                            onChange={(event) =>
                              setSelectedMatches((previous) => ({
                                ...previous,
                                [line.id]: event.target.value,
                              }))
                            }
                          >
                            <option value="">Select bank entry</option>
                            {[
                              ...new Map(
                                [
                                  ...(bankEntries[record.accountId] || []),
                                  ...entries,
                                ].map((entry) => [entry.id, entry]),
                              ).values(),
                            ]
                              .filter(
                                (entry) =>
                                  entry.accountId === record.accountId &&
                                  !("correctionHistory" in entry && entry.correctionHistory) &&
                                  !entry.statementLine &&
                                  !data.reconciliations.some((reconciliation) =>
                                    reconciliation.lines.some(
                                      (item) => item.ledgerEntryId === entry.id,
                                    ),
                                  ),
                              )
                              .map((entry) => (
                                <option key={entry.id} value={entry.id}>
                                  {entry.journal} · {date(entry.date)} ·{" "}
                                  {money(
                                    Number(entry.debit) - Number(entry.credit),
                                  )}{" "}
                                  · {entry.memo}
                                </option>
                              ))}
                          </select>
                        </Field>
                        <button
                          className={secondary}
                          disabled={state.busy || !selectedMatches[line.id]}
                          onClick={() =>
                            void state.run(
                              `/books/reconciliations/${record.id}/match`,
                              {
                                lineId: line.id,
                                ledgerEntryId: selectedMatches[line.id],
                              },
                              "Statement transaction matched.",
                            )
                          }
                        >
                          Match entry
                        </button>
                      </>
                    ) : (
                      <span>Unmatched</span>
                    )}
                  </div>
                ))}
              </div>
            </Panel>
          ))}
        </>
      )}
      {tab === "audit" && (
        <AuditLog key={company} api={api} company={company} />
      )}
    </div>
  );
}

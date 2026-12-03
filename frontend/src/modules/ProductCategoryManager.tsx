import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { productCategoryHierarchy } from '../lib/productCategoryHierarchy';
import type { ProductCategory, ProductCategoryDraft } from '../lib/productCategoryHierarchy';
import './product-category-manager.css';

type Props = {
  categories: readonly ProductCategory[];
  onCreate: (draft: ProductCategoryDraft) => Promise<void>;
  onUpdate: (id: string, changes: Partial<ProductCategoryDraft>) => Promise<void>;
  onClose: () => void;
};

const emptyDraft: ProductCategoryDraft = { name: '', parentId: null };
const maxNameLength = 100;
const maxParentDepth = 1;

export default function ProductCategoryManager({ categories, onCreate, onUpdate, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog?.showModal();
    return () => {
      dialog?.close();
      document.body.style.overflow = previousOverflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  const rows = productCategoryHierarchy(categories);
  const selected = rows.find((category) => category.id === editingId);
  const descendants = selected ? rows.filter((category) => category.ancestorIds.includes(selected.id)) : [];
  const branchHeight = selected
    ? descendants.reduce((height, category) => Math.max(height, category.depth - selected.depth), 0)
    : 0;
  const parents = rows.filter((category) => (
    category.depth + branchHeight <= maxParentDepth
    && category.id !== editingId
    && !category.ancestorIds.some((ancestorId) => ancestorId === editingId)
  ));
  const nameChanged = !selected || draft.name !== selected.name;
  const parentChanged = draft.parentId !== selected?.parentId;
  const validName = !nameChanged || (draft.name.trim().length > 0 && draft.name.trim().length <= maxNameLength);
  const canSave = validName && (!selected || nameChanged || parentChanged);

  function edit(category?: ProductCategory) {
    setEditingId(category?.id ?? null);
    setDraft(category ? { name: category.name, parentId: category.parentId } : emptyDraft);
    setError('');
    setNotice('');
    nameRef.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = draft.name.trim();
      if (selected) {
        const changes: Partial<ProductCategoryDraft> = {};
        if (nameChanged) changes.name = name;
        if (parentChanged) changes.parentId = draft.parentId;
        await onUpdate(selected.id, changes);
        if (nameChanged) setDraft((current) => ({ ...current, name }));
        setNotice(parentChanged ? 'Category moved with its subcategories and items.' : 'Category name saved.');
      } else {
        await onCreate({ name, parentId: draft.parentId });
        setDraft((current) => ({ ...current, name: '' }));
        setNotice(`Category “${name}” added.`);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save this category.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function close() {
    if (!saving.current) onClose();
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="product-category-manager"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="product-category-manager-panel">
        <header className="item-editor-header">
          <h2 id={titleId}>Manage product categories</h2>
          <button type="button" className="item-editor-secondary" onClick={close} disabled={busy}>Close</button>
        </header>
        <div className="product-category-manager-body">
          <p id={descriptionId} className="text-sm text-slate-600">
            Create up to three levels of categories. Choose a different parent to move a category with its subcategories and items.
          </p>
          <div className="product-category-manager-grid">
            <section className="item-editor-card">
              <div className="item-editor-card-header flex-wrap">
                <h3>Category list</h3>
                <button type="button" className="item-editor-secondary" onClick={() => edit()} disabled={busy}>Add category</button>
              </div>
              {rows.length ? (
                <ul className="product-category-manager-tree">
                  {rows.map((category) => (
                    <li key={category.id} style={{ paddingInlineStart: `${category.depth * 0.9}rem` }}>
                      <button
                        type="button"
                        aria-label={`Edit ${category.path}`}
                        aria-current={category.id === editingId}
                        disabled={busy}
                        onClick={() => edit(category)}
                      >
                        {category.name}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-slate-500">No categories yet.</p>}
            </section>
            <form onSubmit={save} className="item-editor-card" aria-busy={busy}>
              <h3>{selected ? 'Edit category' : 'New category'}</h3>
              {selected && <p className="break-words text-sm text-slate-600">{selected.path}</p>}
              <label className="item-editor-field">
                <span>Category name</span>
                <input
                  ref={nameRef}
                  value={draft.name}
                  maxLength={Math.max(maxNameLength, selected?.name.length ?? 0)}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  required
                  disabled={busy}
                />
              </label>
              <label className="item-editor-field">
                <span>Parent category</span>
                <select
                  aria-label="Parent category"
                  value={draft.parentId ?? ''}
                  onChange={(event) => setDraft({ ...draft, parentId: event.target.value || null })}
                  disabled={busy}
                >
                  <option value="">Top level</option>
                  {parents.map((category) => <option key={category.id} value={category.id}>{category.path}</option>)}
                </select>
              </label>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="submit" className="item-editor-primary" disabled={busy || !canSave}>
                  {busy ? 'Saving…' : selected ? 'Save changes' : 'Create category'}
                </button>
              </div>
              {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
              {notice && <p role="status" className="text-sm text-green-800">{notice}</p>}
            </form>
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

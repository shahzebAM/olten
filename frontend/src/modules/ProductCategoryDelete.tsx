import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import type { ProductCategoryRow } from '../lib/productCategoryHierarchy';

type Props = {
  category: ProductCategoryRow;
  categories: readonly ProductCategoryRow[];
  productCount: number;
  disabled: boolean;
  onDelete: (replacementId: string | null) => Promise<void>;
};

export default function ProductCategoryDelete({ category, categories, productCount, disabled, onDelete }: Props) {
  const selectId = useId();
  const [confirming, setConfirming] = useState(false);
  const [replacement, setReplacement] = useState('');
  const [error, setError] = useState('');
  const hasChildren = categories.some((row) => row.parentId === category.id);
  const destinations = categories.filter((row) => row.id !== category.id);
  const occupied = productCount > 0;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || hasChildren || (occupied && !replacement)) return;
    setError('');
    try {
      await onDelete(occupied ? replacement : null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not delete the category.');
    }
  }

  if (hasChildren) return (
    <p className="text-sm text-slate-600">Move the subcategories first to delete this category.</p>
  );

  if (!confirming) return (
    <div>
      <button type="button" className="item-editor-secondary text-rose-700" disabled={disabled} onClick={() => setConfirming(true)}>
        Delete category
      </button>
    </div>
  );

  return (
    <form className="item-editor-card" onSubmit={submit} aria-label="Confirm product category deletion" aria-busy={disabled}>
      <h3 className="break-words">Delete {category.name}?</h3>
      {occupied && (
        <>
          <p className="text-sm text-slate-600">
            Choose a category for {productCount} {productCount === 1 ? 'product' : 'products'} before deleting this category.
          </p>
          {destinations.length ? (
            <label htmlFor={selectId} className="item-editor-field">
              <span>Move products to</span>
              <select id={selectId} aria-label="Move products to" value={replacement} onChange={(event) => setReplacement(event.target.value)} disabled={disabled} required>
                <option value="">Choose a category</option>
                {destinations.map((row) => <option key={row.id} value={row.id}>{row.path}</option>)}
              </select>
            </label>
          ) : <p className="text-sm text-slate-600">Add another category first so the products have a destination.</p>}
        </>
      )}
      {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="item-editor-secondary" disabled={disabled} onClick={() => {
          setConfirming(false);
          setReplacement('');
          setError('');
        }}>Cancel</button>
        <button type="submit" className="item-editor-secondary border-rose-300 text-rose-700" disabled={disabled || (occupied && !replacement)}>
          {disabled ? 'Deleting…' : occupied ? 'Delete and move products' : 'Confirm delete'}
        </button>
      </div>
    </form>
  );
}

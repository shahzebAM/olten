import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { DragEndEvent, KeyboardCoordinateGetter } from '@dnd-kit/core';
import { productCategoryHierarchy } from '../lib/productCategoryHierarchy';
import type { ProductCategory, ProductCategoryDraft, ProductCategoryMove, ProductCategoryRow } from '../lib/productCategoryHierarchy';
import './product-category-manager.css';

type Props = {
  categories: readonly ProductCategory[];
  onCreate: (draft: ProductCategoryDraft) => Promise<void>;
  onUpdate: (id: string, changes: Partial<ProductCategoryDraft>) => Promise<void>;
  onMove: (id: string, changes: ProductCategoryMove) => Promise<void>;
  deleting?: boolean;
  renderDelete?: (row: ProductCategoryRow, disabled: boolean, onDeleted: () => void) => ReactNode;
  onClose: () => void;
};

const emptyDraft: ProductCategoryDraft = { name: '', parentId: null };
const maxNameLength = 100;
const maxParentDepth = 1;

type DropKind = 'before' | 'after' | 'inside' | 'top-level';
const dropId = (kind: DropKind, id = '') => `${kind}:${id}`;

function branchHeight(rows: ProductCategoryRow[], category: ProductCategoryRow) {
  return rows.reduce((height, row) => row.ancestorIds.includes(category.id)
    ? Math.max(height, row.depth - category.depth)
    : height, 0);
}

function categoryDropPositions(rows: ProductCategoryRow[], active: ProductCategoryRow) {
  const destinations = new Map<string, ProductCategoryMove>();
  const height = branchHeight(rows, active);
  const firstByParent = new Map<string | null, string>();
  const nextById = new Map<string, string | null>();
  for (const row of [...rows].reverse()) {
    nextById.set(row.id, firstByParent.get(row.parentId) ?? null);
    if (row.id !== active.id) firstByParent.set(row.parentId, row.id);
  }
  const next = nextById.get(active.id);

  function add(target: string, parentId: string | null, beforeId: string | null) {
    if (parentId !== active.parentId || beforeId !== next) {
      destinations.set(target, { parentId, beforeId });
    }
  }

  for (const row of rows) {
    if (row.id === active.id || row.ancestorIds.includes(active.id)) continue;
    if (row.depth + height <= maxParentDepth) add(dropId('inside', row.id), row.id, null);
    if (row.depth + height > maxParentDepth + 1) continue;
    add(dropId('before', row.id), row.parentId, row.id);
    add(dropId('after', row.id), row.parentId, nextById.get(row.id) ?? null);
  }
  add(dropId('top-level'), null, null);
  return destinations;
}

const categoryKeyboardCoordinates: KeyboardCoordinateGetter = (event, { context }) => {
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.code)) return;
  event.preventDefault();
  const { active, collisionRect, droppableRects, droppableContainers, over } = context;
  if (!active || !collisionRect) return;
  const centerX = collisionRect.left + collisionRect.width / 2;
  const centerY = collisionRect.top + collisionRect.height / 2;
  const possible = droppableContainers.getEnabled().filter(({ id }) => {
    const rect = droppableRects.get(id);
    if (!rect || id === over?.id) return false;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (event.code === 'ArrowDown') return y > centerY;
    if (event.code === 'ArrowUp') return y < centerY;
    return event.code === 'ArrowRight' ? x > centerX : x < centerX;
  });
  const [closest] = closestCenter({ active, collisionRect, droppableRects, droppableContainers: possible, pointerCoordinates: null });
  const rect = closest && droppableRects.get(closest.id);
  if (rect) return {
    x: rect.left + (rect.width - collisionRect.width) / 2,
    y: rect.top + (rect.height - collisionRect.height) / 2,
  };
};

function CategoryDropZone({ kind, categoryId, label, enabled, dragging }: {
  kind: Exclude<DropKind, 'inside'>;
  categoryId?: string;
  label: string;
  enabled: boolean;
  dragging: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dropId(kind, categoryId), disabled: !enabled, data: { label } });
  return <div ref={setNodeRef} className="product-category-drop-zone"
    data-category-drop={kind} data-category-id={categoryId}
    data-drop-ready={dragging && enabled} data-drop-over={isOver}
    data-drop-label={label} aria-hidden="true" />;
}

function CategoryTreeRow({ category, selected, busy, dragging, destinations, onClick }: {
  category: ProductCategoryRow;
  selected: boolean;
  busy: boolean;
  dragging: boolean;
  destinations: Map<string, ProductCategoryMove>;
  onClick: () => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: category.id, disabled: busy, data: { label: category.path },
  });
  const accepts = (kind: DropKind) => dragging && destinations.has(dropId(kind, category.id));
  const { setNodeRef: setInsideRef, isOver } = useDroppable({
    id: dropId('inside', category.id), disabled: !accepts('inside'), data: { label: `Inside ${category.path}` },
  });

  return (
    <li style={{ paddingInlineStart: `${category.depth * 0.9}rem` }}>
      <CategoryDropZone kind="before" categoryId={category.id} label={`Before ${category.path}`} enabled={accepts('before')} dragging={dragging} />
      <div ref={setNodeRef} className="product-category-tree-row" data-dragging={isDragging}>
        <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} disabled={busy}
          className="product-category-drag-handle" aria-label={`Drag ${category.path}`} title={`Drag ${category.path}`}>
          <svg width="16" height="20" viewBox="0 0 16 20" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="5" r="1.5" /><circle cx="11" cy="5" r="1.5" />
            <circle cx="5" cy="10" r="1.5" /><circle cx="11" cy="10" r="1.5" />
            <circle cx="5" cy="15" r="1.5" /><circle cx="11" cy="15" r="1.5" />
          </svg>
        </button>
        <button type="button" ref={setInsideRef} className="product-category-tree-name"
          aria-label={`Edit ${category.path}`} aria-current={selected} disabled={busy}
          data-category-drop="inside" data-category-id={category.id}
          data-drop-ready={accepts('inside')} data-drop-over={isOver} onClick={onClick}>
          {category.name}
        </button>
      </div>
      <CategoryDropZone kind="after" categoryId={category.id} label={`After ${category.path}`} enabled={accepts('after')} dragging={dragging} />
    </li>
  );
}

export default function ProductCategoryManager({ categories, onCreate, onUpdate, onMove, deleting = false, renderDelete, onClose }: Props) {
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
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(null);
  const disabled = busy || deleting;
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: categoryKeyboardCoordinates }),
  );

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
  const height = selected ? branchHeight(rows, selected) : 0;
  const parents = rows.filter((category) => (
    category.depth + height <= maxParentDepth
    && category.id !== editingId
    && !category.ancestorIds.some((ancestorId) => ancestorId === editingId)
  ));
  const nameChanged = !selected || draft.name !== selected.name;
  const parentChanged = draft.parentId !== selected?.parentId;
  const validName = !nameChanged || (draft.name.trim().length > 0 && draft.name.trim().length <= maxNameLength);
  const canSave = validName && (!selected || nameChanged || parentChanged);
  const activeCategory = rows.find((category) => category.id === activeCategoryId);
  const destinations = activeCategory ? categoryDropPositions(rows, activeCategory) : new Map<string, ProductCategoryMove>();
  const siblings = selected ? rows.filter((category) => category.parentId === selected.parentId) : [];
  const siblingIndex = selected ? siblings.indexOf(selected) : -1;
  const formDisabled = disabled || Boolean(activeCategory);

  function edit(category?: ProductCategory) {
    setEditingId(category?.id ?? null);
    setDraft(category ? { name: category.name, parentId: category.parentId } : emptyDraft);
    setError('');
    setNotice('');
    nameRef.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || disabled || saving.current) return;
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

  async function move(category: ProductCategoryRow, change: ProductCategoryMove) {
    if (disabled || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await onMove(category.id, change);
      if (category.id === editingId && change.parentId !== category.parentId) {
        setDraft((current) => ({ ...current, parentId: change.parentId }));
      }
      setNotice(change.parentId === category.parentId ? 'Category order saved.' : 'Category moved with its subcategories and items.');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to move this category.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function dragEnd({ active, over, delta }: DragEndEvent) {
    setActiveCategoryId(null);
    if (!over || (!delta.x && !delta.y)) return;
    const category = rows.find((row) => row.id === active.id);
    const change = destinations.get(String(over.id));
    if (category && change) void move(category, change);
  }

  function close() {
    if (!saving.current && !deleting && !activeCategory) onClose();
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
          <button type="button" className="item-editor-secondary" onClick={close} disabled={formDisabled}>Close</button>
        </header>
        <div className="product-category-manager-body">
          <p id={descriptionId} className="text-sm text-slate-600">
            Drag a handle above or below a category to reorder, or onto its name to move the branch inside. You can also use the move controls.
          </p>
          <div className="product-category-manager-grid">
            <section className="item-editor-card">
              <div className="item-editor-card-header flex-wrap">
                <h3>Category list</h3>
                <button type="button" className="item-editor-secondary" onClick={() => edit()} disabled={formDisabled}>Add category</button>
              </div>
              {rows.length ? (
                <DndContext sensors={sensors}
                  accessibility={{
                    screenReaderInstructions: {
                      draggable: 'Press Space to pick up this category, arrow keys to choose a destination, Space to drop, or Escape to cancel.',
                    },
                    announcements: {
                      onDragStart: ({ active }) => `Picked up ${active.data.current?.label}.`,
                      onDragOver: ({ over }) => over?.data.current?.label ?? 'No destination selected.',
                      onDragEnd: () => 'Drag ended.',
                      onDragCancel: () => 'Move cancelled.',
                    },
                  }}
                  collisionDetection={(args) => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args)}
                  onDragStart={({ active }) => setActiveCategoryId(String(active.id))}
                  onDragEnd={dragEnd} onDragCancel={() => setActiveCategoryId(null)}>
                  <ul className="product-category-manager-tree">
                    {rows.map((category) => (
                      <CategoryTreeRow key={category.id} category={category} selected={category.id === editingId}
                        busy={disabled} dragging={Boolean(activeCategory)} destinations={destinations}
                        onClick={() => { if (!activeCategory) edit(category); }} />
                    ))}
                    <li>
                      <CategoryDropZone kind="top-level" label="Move to top level"
                        enabled={destinations.has(dropId('top-level'))} dragging={Boolean(activeCategory)} />
                    </li>
                  </ul>
                  <DragOverlay dropAnimation={null}>
                    {activeCategory && <span className="product-category-drag-preview">{activeCategory.name}</span>}
                  </DragOverlay>
                </DndContext>
              ) : <p className="text-sm text-slate-500">No categories yet.</p>}
            </section>
            <div className="product-category-manager-editor">
              <form onSubmit={save} className="item-editor-card" aria-busy={disabled}>
                <h3>{selected ? 'Edit category' : 'New category'}</h3>
                {selected && <p className="break-words text-sm text-slate-600">{selected.path}</p>}
                {selected && siblings.length > 1 && (
                  <div className="product-category-move-controls">
                    <button type="button" className="item-editor-secondary" disabled={formDisabled || siblingIndex < 1}
                      onClick={() => { void move(selected, { parentId: selected.parentId, beforeId: siblings[siblingIndex - 1].id }); }}>Move earlier</button>
                    <button type="button" className="item-editor-secondary" disabled={formDisabled || siblingIndex >= siblings.length - 1}
                      onClick={() => { void move(selected, { parentId: selected.parentId, beforeId: siblings[siblingIndex + 2]?.id ?? null }); }}>Move later</button>
                  </div>
                )}
                <label className="item-editor-field">
                  <span>Category name</span>
                  <input
                    ref={nameRef}
                    value={draft.name}
                    maxLength={Math.max(maxNameLength, selected?.name.length ?? 0)}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    required
                    disabled={formDisabled}
                  />
                </label>
                <label className="item-editor-field">
                  <span>Parent category</span>
                  <select
                    aria-label="Parent category"
                    value={draft.parentId ?? ''}
                    onChange={(event) => setDraft({ ...draft, parentId: event.target.value || null })}
                    disabled={formDisabled}
                  >
                    <option value="">Top level</option>
                    {parents.map((category) => <option key={category.id} value={category.id}>{category.path}</option>)}
                  </select>
                </label>
                <div className="flex flex-wrap justify-end gap-2">
                  <button type="submit" className="item-editor-primary" disabled={formDisabled || !canSave}>
                    {busy ? 'Saving…' : selected ? 'Save changes' : 'Create category'}
                  </button>
                </div>
                {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
                {notice && <p role="status" className="text-sm text-green-800">{notice}</p>}
              </form>
              {selected && renderDelete?.(selected, formDisabled, () => {
                setEditingId(null);
                setDraft(emptyDraft);
                setError('');
                setNotice('Category deleted.');
              })}
            </div>
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

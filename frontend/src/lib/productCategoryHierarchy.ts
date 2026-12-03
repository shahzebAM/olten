export type ProductCategory = {
  id: string;
  name: string;
  parentId: string | null;
  position?: number;
  productCount?: number;
};

export type ProductCategoryDraft = Pick<ProductCategory, 'name' | 'parentId'>;
export type ProductCategoryMove = { parentId: string | null; beforeId: string | null };

export type ProductCategoryRow = ProductCategory & {
  depth: number;
  path: string;
  ancestorIds: string[];
};

export function productCategoryHierarchy(categories: readonly ProductCategory[]): ProductCategoryRow[] {
  const childrenByParent = new Map<string | null, ProductCategory[]>();
  for (const category of [...categories].sort((a, b) =>
    (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
    const siblings = childrenByParent.get(category.parentId) ?? [];
    siblings.push(category);
    childrenByParent.set(category.parentId, siblings);
  }

  const rows: ProductCategoryRow[] = [];
  function visit(parentId: string | null, parentPath: string, ancestorIds: string[]) {
    for (const category of childrenByParent.get(parentId) ?? []) {
      const path = parentPath ? `${parentPath} › ${category.name}` : category.name;
      rows.push({ ...category, path, ancestorIds, depth: ancestorIds.length });
      visit(category.id, path, [...ancestorIds, category.id]);
    }
  }

  visit(null, '', []);
  return rows;
}

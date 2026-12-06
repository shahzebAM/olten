import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { object, text } from '../importation/importation.validation';

type Tx = Prisma.TransactionClient;
const categoryFields = {
  id: true,
  name: true,
  parentId: true,
  position: true,
} as const;
type Category = Prisma.ProductCategoryGetPayload<{
  select: typeof categoryFields;
}>;

function listCategories(tx: Tx, company: string) {
  return tx.productCategory.findMany({
    where: { company },
    select: categoryFields,
    orderBy: [{ position: 'asc' }, { name: 'asc' }, { id: 'asc' }],
  });
}

export async function getProductCategories(
  prisma: PrismaClient,
  company: string,
) {
  return prisma.$transaction(
    async (tx) => {
      const categories = await listCategories(tx, company);
      const groups = await tx.product.groupBy({
        where: { company },
        by: ['productCategoryId', 'category'],
        _count: { _all: true },
      });
      const linked = new Map<string, number>();
      const legacy = new Map<string, number>();
      for (const group of groups) {
        const counts = group.productCategoryId === null ? legacy : linked;
        const key = group.productCategoryId ?? group.category;
        counts.set(key, (counts.get(key) ?? 0) + group._count._all);
      }
      return categories.map((category) => ({
        ...category,
        productCount:
          (linked.get(category.id) ?? 0) +
          (category.parentId === null ? (legacy.get(category.name) ?? 0) : 0),
      }));
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

type CategoryPosition = Pick<Category, 'id' | 'position'>;

function categoryPlacement(
  categories: Category[],
  current: Category | undefined,
  parentId: string | null,
  beforeId: string | null,
) {
  const destination = categories.filter(
    (row) => row.parentId === parentId && row.id !== current?.id,
  );
  const position =
    beforeId === null
      ? destination.length
      : destination.findIndex((row) => row.id === beforeId);
  if (position < 0)
    throw new BadRequestException(
      'The category to place before must be a sibling in the destination.',
    );
  const changes: CategoryPosition[] = [];
  const addChange = (row: Category, index: number) => {
    if (row.position !== index) changes.push({ id: row.id, position: index });
  };
  destination.forEach((row, index) =>
    addChange(row, index < position ? index : index + 1),
  );
  if (current && current.parentId !== parentId) {
    categories
      .filter(
        (row) => row.parentId === current.parentId && row.id !== current.id,
      )
      .forEach(addChange);
  }
  return { position, siblingPositions: changes };
}

async function updateCategoryPositions(
  tx: Tx,
  company: string,
  changes: CategoryPosition[],
) {
  if (changes.length === 0) return;
  const values = Prisma.join(
    changes.map(
      ({ id, position }) => Prisma.sql`(${id}::text, ${position}::integer)`,
    ),
  );
  await tx.$executeRaw`
    UPDATE "ProductCategory" AS category SET "position" = changed.position
    FROM (VALUES ${values}) AS changed(id, position)
    WHERE category."company" = ${company} AND category."id" = changed.id
  `;
}

async function lockCategories(tx: Tx, company: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`product-category:${company}`}))`;
}

function parentDepth(
  rows: Map<string, Category>,
  parentId: string | null,
  categoryId?: string,
) {
  const visited = new Set<string>();
  for (let id = parentId; id !== null;) {
    if (id === categoryId || visited.has(id))
      throw new BadRequestException(
        'A category cannot move into itself or one of its subcategories.',
      );
    visited.add(id);
    const parent = rows.get(id);
    if (!parent)
      throw new BadRequestException(
        'The parent category was not found in this workspace.',
      );
    id = parent.parentId;
  }
  return visited.size;
}

function branchHeight(categories: Category[], categoryId: string) {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of categories) {
    if (parentId === null) continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(id);
    children.set(parentId, siblings);
  }
  const visited = new Set<string>();
  let level = [categoryId];
  let height = 0;
  while (level.length > 0) {
    height++;
    for (const id of level) {
      if (visited.has(id))
        throw new BadRequestException('This category branch contains a cycle.');
      visited.add(id);
    }
    level = level.flatMap((id) => children.get(id) ?? []);
  }
  return height;
}

function categoryConflict(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002')
      throw new ConflictException(
        'A category with this name already exists under the selected parent.',
      );
    if (error.code === 'P2034')
      throw new ConflictException(
        'The catalog changed while saving. Refresh and try again.',
      );
  }
  throw error;
}

export async function productCategoryTransaction<Result>(
  prisma: PrismaClient,
  write: (tx: Tx) => Promise<Result>,
  timeout?: number,
): Promise<Result> {
  // Legacy product edits already use serializable transactions. Start every
  // category writer at that isolation level so a snapshot taken before the
  // company lock cannot silently insert a duplicate or validate a stale tree.
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(write, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        ...(timeout === undefined ? {} : { timeout }),
      });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2034' ||
        attempt === 2
      )
        categoryConflict(error);
    }
  }
}

export async function saveProductCategory(
  prisma: PrismaClient,
  company: string,
  value: unknown,
  categoryId?: string,
) {
  const input = object(value);
  const submittedName =
    input.name === undefined && categoryId !== undefined
      ? undefined
      : text(input.name, 'Category name', true, 100);
  const submittedParent =
    input.parentId === null || input.parentId === undefined
      ? input.parentId
      : text(input.parentId, 'Parent category', true, 100);
  const beforeId =
    input.beforeId === null || input.beforeId === undefined
      ? input.beforeId
      : text(input.beforeId, 'Sibling category', true, 100);
  return await productCategoryTransaction(prisma, async (tx) => {
    await lockCategories(tx, company);
    const categories = await listCategories(tx, company);
    const byId = new Map(categories.map((category) => [category.id, category]));
    const current = categoryId === undefined ? undefined : byId.get(categoryId);
    if (categoryId !== undefined && !current)
      throw new NotFoundException('Category not found in this workspace.');
    const name = submittedName ?? current?.name;
    if (name === undefined)
      throw new BadRequestException('A category name is required.');
    const parentId =
      submittedParent === undefined
        ? (current?.parentId ?? null)
        : submittedParent;
    if (
      current?.name === name &&
      current.parentId === parentId &&
      beforeId === undefined
    )
      return current;

    const depth = parentDepth(byId, parentId, categoryId);
    const height = current ? branchHeight(categories, current.id) : 1;
    if (depth + height > 3)
      throw new BadRequestException(
        'Product categories can have at most three levels.',
      );

    if (
      (!current || current.parentId !== parentId || current.name !== name) &&
      categories.some(
        (category) =>
          category.id !== categoryId &&
          category.parentId === parentId &&
          category.name.trim().toLowerCase() === name.trim().toLowerCase(),
      )
    )
      throw new ConflictException(
        'A category with this name already exists under the selected parent.',
      );

    const initialPosition =
      current?.position ??
      (categories.filter((row) => row.parentId === parentId).at(-1)?.position ??
        -1) + 1;
    const { position, siblingPositions } =
      beforeId !== undefined || (current && current.parentId !== parentId)
        ? categoryPlacement(categories, current, parentId, beforeId ?? null)
        : { position: initialPosition, siblingPositions: [] };
    if (!current) {
      const created = await tx.productCategory.create({
        data: { company, name, parentId, position },
        select: categoryFields,
      });
      await updateCategoryPositions(tx, company, siblingPositions);
      return { ...created, siblingPositions };
    }

    const saved = await tx.productCategory.update({
      where: { id_company: { id: current.id, company } },
      data: { name, parentId, position },
      select: categoryFields,
    });
    await updateCategoryPositions(tx, company, siblingPositions);
    // A legacy item created during rollout can still have a flat category
    // with no ID. Attach such items before leaving this root's old name.
    if (
      current.parentId === null &&
      (parentId !== null || name !== current.name)
    )
      await tx.product.updateMany({
        where: { company, category: current.name, productCategoryId: null },
        data: { category: name, productCategoryId: current.id },
      });
    if (name !== current.name)
      await tx.product.updateMany({
        where: {
          company,
          productCategoryId: current.id,
          category: { not: name },
        },
        data: { category: name },
      });
    return { ...saved, siblingPositions };
  });
}

export async function deleteProductCategory(
  prisma: PrismaClient,
  company: string,
  id: string,
  value: unknown,
) {
  const input = object(value ?? {});
  const replacementId =
    input.replacementId == null
      ? null
      : text(input.replacementId, 'Replacement category', true, 100);
  return productCategoryTransaction(prisma, async (tx) => {
    await lockCategories(tx, company);
    const categories = await listCategories(tx, company);
    const category = categories.find((row) => row.id === id);
    if (!category)
      throw new NotFoundException('Category not found in this workspace.');
    if (categories.some((row) => row.parentId === id))
      throw new ConflictException(
        'Move its subcategories before deleting this category.',
      );

    const products: Prisma.ProductWhereInput = {
      company,
      OR: [
        { productCategoryId: id },
        ...(category.parentId === null
          ? [{ productCategoryId: null, category: category.name }]
          : []),
      ],
    };
    let movedProducts = 0;
    if (replacementId !== null) {
      const replacement = categories.find(
        (row) => row.id === replacementId && row.id !== id,
      );
      if (!replacement)
        throw new BadRequestException(
          'Choose a different replacement category in this workspace.',
        );
      const moved = await tx.product.updateMany({
        where: products,
        data: { category: replacement.name, productCategoryId: replacement.id },
      });
      movedProducts = moved.count;
    } else if (await tx.product.count({ where: products })) {
      throw new ConflictException(
        'Choose a replacement category for the existing products.',
      );
    }

    await tx.productCategory.delete({ where: { id_company: { id, company } } });
    return { id, movedProducts };
  });
}

type ItemCategory = { category: string; productCategoryId: string | null };

// One locked tree per import. Match sibling names, since separate branches
// can use the same subcategory name.
export async function importCategoryResolver(tx: Tx, company: string) {
  await lockCategories(tx, company);
  const categories = await listCategories(tx, company);
  return async (path: string[]): Promise<ItemCategory> => {
    let parentId: string | null = null;
    let category!: Category;
    for (const name of path) {
      const siblings = categories.filter((row) => row.parentId === parentId);
      category =
        siblings.find((row) => row.name === name) ??
        siblings.find(
          (row) => row.name.trim().toLowerCase() === name.toLowerCase(),
        ) ??
        (await tx.productCategory.create({
          data: {
            company,
            name,
            parentId,
            position: (siblings.at(-1)?.position ?? -1) + 1,
          },
          select: categoryFields,
        }));
      if (!siblings.includes(category)) categories.push(category);
      parentId = category.id;
    }
    return { category: category.name, productCategoryId: category.id };
  };
}

export async function itemCategory(
  tx: Tx,
  company: string,
  input: Record<string, unknown>,
  current?: ItemCategory,
): Promise<Partial<ItemCategory>> {
  if (
    current &&
    input.productCategoryId === undefined &&
    (input.category === undefined || input.category === current.category)
  )
    return {};
  const explicitId = input.productCategoryId;
  await lockCategories(tx, company);
  if (explicitId !== undefined && explicitId !== null) {
    const id = text(explicitId, 'Product category', true, 100)!;
    const category = await tx.productCategory.findUnique({
      where: { id_company: { id, company } },
      select: categoryFields,
    });
    if (!category)
      throw new BadRequestException(
        'Product category not found in this workspace.',
      );
    return {
      productCategoryId: category.id,
      category:
        current?.productCategoryId === category.id
          ? current.category
          : category.name,
    };
  }
  if (
    input.category !== undefined &&
    input.category !== null &&
    typeof input.category !== 'string'
  )
    throw new BadRequestException('Product category names must be text.');
  const raw = typeof input.category === 'string' ? input.category : 'General';
  const name = raw.trim() || 'General';
  const roots = await tx.productCategory.findMany({
    where: { company, parentId: null },
    select: categoryFields,
    orderBy: [{ position: 'asc' }, { name: 'asc' }, { id: 'asc' }],
  });
  const category =
    roots.find((root) => root.name === raw) ??
    roots.find((root) => root.name === name) ??
    roots.find(
      (root) => root.name.trim().toLowerCase() === name.toLowerCase(),
    ) ??
    (await tx.productCategory.create({
      data: { company, name, position: (roots.at(-1)?.position ?? -1) + 1 },
      select: categoryFields,
    }));
  return { category: category.name, productCategoryId: category.id };
}

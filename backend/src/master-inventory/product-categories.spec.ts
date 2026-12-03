import type { PrismaClient } from '@prisma/client';
import {
  deleteProductCategory,
  getProductCategories,
  saveProductCategory,
} from './product-categories';

const company = 'Catalog test';
const first = { id: 'first', name: 'First', parentId: null, position: 0 };
const second = { id: 'second', name: 'Second', parentId: null, position: 1 };
const childA = { id: 'a', name: 'Nails', parentId: first.id, position: 0 };
const childB = { id: 'b', name: 'Pins', parentId: first.id, position: 1 };
const childC = { id: 'c', name: 'Plates', parentId: second.id, position: 0 };

function fixture(categories = [first, childA, childC, second, childB]) {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    productCategory: {
      findMany: jest.fn().mockResolvedValue(categories),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id_company: { id: string } };
          data: object;
        }) => Promise.resolve({ id: where.id_company.id, ...data }),
      ),
      delete: jest.fn(),
    },
    product: {
      groupBy: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
  };
  const prisma = {
    $transaction: (write: (database: typeof tx) => unknown) => write(tx),
  } as unknown as PrismaClient;
  return { prisma, tx };
}

it('counts linked and matching legacy products only for their assigned category', async () => {
  const { prisma, tx } = fixture();
  tx.product.groupBy.mockResolvedValue([
    { productCategoryId: first.id, category: first.name, _count: { _all: 2 } },
    { productCategoryId: null, category: first.name, _count: { _all: 1 } },
    {
      productCategoryId: childA.id,
      category: childA.name,
      _count: { _all: 4 },
    },
    { productCategoryId: null, category: childA.name, _count: { _all: 3 } },
  ]);
  const categories = await getProductCategories(prisma, company);
  expect(categories.map(({ id, productCount }) => [id, productCount])).toEqual([
    ['first', 3],
    ['a', 4],
    ['c', 0],
    ['second', 0],
    ['b', 0],
  ]);
  expect(tx.product.groupBy).toHaveBeenCalledWith(
    expect.objectContaining({ where: { company } }),
  );
});

it('returns the new order for both sets of siblings after moving a category', async () => {
  const { prisma, tx } = fixture();
  await expect(
    saveProductCategory(
      prisma,
      company,
      { parentId: second.id, beforeId: childC.id },
      childA.id,
    ),
  ).resolves.toMatchObject({
    id: childA.id,
    parentId: second.id,
    position: 0,
    siblingPositions: [
      { id: childC.id, position: 1 },
      { id: childB.id, position: 0 },
    ],
  });
  expect(tx.product.updateMany).not.toHaveBeenCalled();
});

it('refuses a drop relative to a category outside the destination siblings', async () => {
  const { prisma, tx } = fixture();
  await expect(
    saveProductCategory(prisma, company, { beforeId: childC.id }, childA.id),
  ).rejects.toMatchObject({ status: 400 });
  expect(tx.productCategory.update).not.toHaveBeenCalled();
});

it('reassigns matching products before deleting a category, including legacy rows', async () => {
  const { prisma, tx } = fixture([first, second]);
  await expect(
    deleteProductCategory(prisma, company, first.id, {
      replacementId: second.id,
    }),
  ).resolves.toEqual({ id: first.id, movedProducts: 2 });
  expect(tx.product.updateMany).toHaveBeenCalledWith({
    where: {
      company,
      OR: [
        { productCategoryId: first.id },
        { productCategoryId: null, category: first.name },
      ],
    },
    data: { category: second.name, productCategoryId: second.id },
  });
  expect(tx.productCategory.delete).toHaveBeenCalledWith({
    where: { id_company: { id: first.id, company } },
  });
  expect(tx.product.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
    tx.productCategory.delete.mock.invocationCallOrder[0],
  );
});

it('preserves categories with subcategories or products until reassignment is possible', async () => {
  const { prisma, tx } = fixture();
  await expect(
    deleteProductCategory(prisma, company, first.id, {
      replacementId: second.id,
    }),
  ).rejects.toThrow('Move its subcategories');
  tx.product.count.mockResolvedValueOnce(1);
  await expect(
    deleteProductCategory(prisma, company, childA.id, {}),
  ).rejects.toThrow('Choose a replacement');
  await expect(
    deleteProductCategory(prisma, company, childA.id, {
      replacementId: 'another-workspace',
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(tx.product.updateMany).not.toHaveBeenCalled();
  expect(tx.productCategory.delete).not.toHaveBeenCalled();
});

it('deletes an empty leaf without assigning any products', async () => {
  const { prisma, tx } = fixture();
  await expect(
    deleteProductCategory(prisma, company, childA.id, undefined),
  ).resolves.toEqual({ id: childA.id, movedProducts: 0 });
  expect(tx.product.updateMany).not.toHaveBeenCalled();
  expect(tx.productCategory.delete).toHaveBeenCalledTimes(1);
});

import {
  Controller,
  Get,
  Post,
  Body,
  Headers,
  Query,
  Delete,
  Param,
  Patch,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UseGuards,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { withCompanyRows } from '../employees/payroll-company-scope';
import {
  assertLegacyStockFloor,
  lockProduct,
  validateLocation,
} from '../fulfillment/fulfillment.stock';
import { integer, object, text } from '../importation/importation.validation';
import {
  LegacyCompanyRecord,
  LegacyErpAccess,
  LegacyErpAuthGuard,
  LegacyReadModules,
  LegacySuperAdminOnly,
} from '../auth/legacy-erp-auth.guard';
import {
  deleteProductCategory,
  getProductCategories,
  importCategoryResolver,
  itemCategory,
  productCategoryTransaction,
  saveProductCategory,
} from './product-categories';
import {
  importSkuKey,
  readProductCatalogImport,
} from './product-catalog-import';

const productTextFields = [
  ['manufacturerPartNumber', 'Manufacturer part number', 100],
  ['purchaseDescription', 'Purchase description', 2000],
  ['salesDescription', 'Sales description', 2000],
  ['itemNotes', 'Item notes', 4000],
] as const;

function catalogQuantity(value: unknown, fallback: number): number {
  const quantity = parseInt(String(value));
  return Number.isNaN(quantity) ? fallback : quantity;
}

function catalogPurchasePrice(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === 'string')
    return value.trim() ? parseFloat(value) || 0 : null;
  return typeof value === 'number' ? value || 0 : 0;
}

@Controller()
@UseGuards(LegacyErpAuthGuard)
@LegacyErpAccess('inventory')
export class MasterInventoryController {
  private prisma = new PrismaClient();

  private async assertUntrackedMutation(
    tx: Prisma.TransactionClient,
    company: string,
    productId: number,
  ) {
    if (await tx.warehouseLot.count({ where: { company, productId } })) {
      throw new ConflictException(
        'This product has tracked warehouse stock. Use Warehouse Operations for quantity changes.',
      );
    }
  }

  private async productDetails(
    tx: Prisma.TransactionClient,
    company: string,
    input: Record<string, unknown>,
    productId?: number,
  ) {
    const details: Pick<
      Prisma.ProductUncheckedCreateInput,
      | (typeof productTextFields)[number][0]
      | 'customFields'
      | 'preferredSupplierId'
      | 'parentProductId'
      | 'isActive'
    > = {};
    for (const [key, label, maxLength] of productTextFields) {
      const value = input[key];
      if (value !== undefined) {
        details[key] =
          text(
            typeof value === 'string' ? value.trim() : value,
            label,
            false,
            maxLength,
          ) ?? null;
      }
    }
    if (input.customFields === null) {
      details.customFields = Prisma.DbNull;
    } else if (input.customFields !== undefined) {
      const entries = Object.entries(object(input.customFields));
      if (entries.length > 12)
        throw new BadRequestException(
          'An item can have at most 12 custom fields.',
        );
      const fields = new Map<string, string>();
      for (const [key, value] of entries) {
        const fieldName = text(key, 'Custom field name', true, 60)!;
        if (fields.has(fieldName))
          throw new BadRequestException('Custom field names must be distinct.');
        if (typeof value !== 'string' || value.length > 500)
          throw new BadRequestException(
            'Custom field values must be text up to 500 characters.',
          );
        fields.set(fieldName, value);
      }
      details.customFields = Object.fromEntries(fields);
    }
    if (input.isActive !== undefined) {
      if (typeof input.isActive !== 'boolean')
        throw new BadRequestException(
          'Item status must be active or inactive.',
        );
      details.isActive = input.isActive;
    }
    if (input.preferredSupplierId !== undefined) {
      const supplierId =
        text(input.preferredSupplierId, 'Preferred supplier', false, 100) ??
        null;
      if (
        supplierId !== null &&
        !(await tx.supplier.findFirst({
          where: { id: supplierId, company },
          select: { id: true },
        }))
      ) {
        throw new BadRequestException(
          'Preferred supplier not found in this workspace.',
        );
      }
      details.preferredSupplierId = supplierId;
    }
    if (input.parentProductId !== undefined) {
      const parentId =
        input.parentProductId === null
          ? null
          : integer(input.parentProductId, 'Parent product', 1);
      const visited = new Set<number>(
        productId === undefined ? [] : [productId],
      );
      let ancestorId = parentId;
      while (ancestorId !== null) {
        if (visited.has(ancestorId))
          throw new BadRequestException(
            'A parent product cannot create an item hierarchy cycle.',
          );
        visited.add(ancestorId);
        const ancestor = await tx.product.findFirst({
          where: { id: ancestorId, company, deletedAt: null },
          select: { parentProductId: true },
        });
        if (!ancestor)
          throw new BadRequestException(
            'Parent product not found in this workspace.',
          );
        ancestorId = ancestor.parentProductId;
      }
      details.parentProductId = parentId;
    }
    return details;
  }

  // ==========================================
  // 1. PRODUCTS (Master Catalog)
  // ==========================================
  @Post('products')
  async createProduct(@Body() data: any) {
    try {
      const input = object(data);
      const company = text(input.company, 'Company', true, 100)!;
      return await productCategoryTransaction(this.prisma, async (tx) => {
        const details = await this.productDetails(tx, company, input);
        const category = await itemCategory(tx, company, input);
        const product = await tx.product.create({
          data: {
            company,
            name: data.name,
            sku: data.sku,
            category: 'General',
            ...category,
            purchasePrice: catalogPurchasePrice(input.purchasePrice),
            sellingPrice: parseFloat(data.sellingPrice) || 0,
            minQuantity: catalogQuantity(input.minQuantity, 10),
            reorderLevel: catalogQuantity(input.reorderLevel, 20),
            unit: data.unit || 'pcs',
            vatSetting: data.vatSetting || 'NONE',
            currentStock: parseInt(data.initialQuantity) || 0,
            imageUrl: data.imageUrl || null,
            barcode: data.barcode || null,
            cmdn: typeof input.cmdn === 'string' ? input.cmdn : null,
            createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
            ...details,
          },
        });

        if (data.initialQuantity && parseInt(data.initialQuantity) > 0) {
          await tx.inventoryMovement.create({
            data: {
              company,
              productId: product.id,
              productName: product.name,
              sku: product.sku,
              type: 'RECEIVE',
              quantity: parseInt(data.initialQuantity),
              previousStock: 0,
              newStock: parseInt(data.initialQuantity),
              remarks: 'Initial System Entry (Master Stock)',
              user: data.username || 'System Admin',
              warehouseId: null, 
              employeeId: null,
              batchNumber: data.batchNumber || null,
              expirationDate: data.expirationDate ? new Date(data.expirationDate).toISOString() : null,
            }
          });
        }
        return product;
      });
    } catch (error: any) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      throw new Error(`Unified Product Creation Error: ${error.message}`);
    }
  }

  @Get('products')
  @LegacyReadModules('purchasing', 'sales', 'importation')
  async findAllProducts(@Query('company') company: string) {
    if (!company) return [];
    return this.prisma.product.findMany({ where: { company }, orderBy: { id: 'desc' } });
  }

  @Post('products/import')
  @LegacySuperAdminOnly()
  importProducts(
    @Headers('x-company') company: string,
    @Body() input: unknown,
  ) {
    const { rows, username } = readProductCatalogImport(input);
    return productCategoryTransaction(
      this.prisma,
      async (tx) => {
        const resolveCategory = await importCategoryResolver(tx, company);
        const products = await tx.product.findMany({
          where: { company },
          select: {
            id: true,
            sku: true,
            name: true,
            category: true,
            productCategoryId: true,
            currentStock: true,
            purchasePrice: true,
            deletedAt: true,
          },
        });
        const bySku = new Map<string, (typeof products)[number][]>();
        for (const product of products) {
          const key = importSkuKey(product.sku);
          const matches = bySku.get(key) ?? [];
          matches.push(product);
          bySku.set(key, matches);
        }
        let updated = 0;
        let unchanged = 0;
        const newProducts: Prisma.ProductCreateManyInput[] = [];
        for (const row of rows) {
          const matches = bySku.get(row.key) ?? [];
          const existing = matches[0];
          if (matches.length > 1 || existing?.deletedAt) {
            throw new ConflictException(
              `Row ${row.rowNumber} matches multiple products or an archived item. Review this item code in the catalog.`,
            );
          }
          if (!existing) {
            newProducts.push({
              company,
              sku: row.sku,
              name: row.name,
              ...(await resolveCategory(row.path ?? ['General'])),
              purchasePrice: row.purchasePrice ?? null,
              currentStock: row.currentStock ?? 0,
              sellingPrice: 0,
              unit: 'pcs',
              vatSetting: 'NONE',
              barcode: row.sku.toUpperCase(),
            });
            continue;
          }
          const category = row.path
            ? await resolveCategory(row.path)
            : undefined;
          const data: Prisma.ProductUncheckedUpdateInput = {};
          if (row.name !== existing.name) data.name = row.name;
          if (
            category &&
            (category.productCategoryId !== existing.productCategoryId ||
              category.category !== existing.category)
          ) {
            Object.assign(data, category);
          }
          if (
            row.purchasePrice !== undefined &&
            row.purchasePrice !== existing.purchasePrice
          ) {
            data.purchasePrice = row.purchasePrice;
          }
          if (
            row.currentStock !== undefined &&
            row.currentStock !== existing.currentStock
          ) {
            await lockProduct(tx, company, existing.id);
            await assertLegacyStockFloor(
              tx,
              company,
              existing.id,
              'MASTER',
              row.currentStock,
            );
            await this.assertUntrackedMutation(tx, company, existing.id);
            data.currentStock = row.currentStock;
          }
          if (Object.keys(data).length) {
            await tx.product.update({
              where: { id: existing.id, company },
              data,
            });
            updated++;
          } else unchanged++;
        }
        const inserted = newProducts.length
          ? await tx.product.createManyAndReturn({
              data: newProducts,
              select: { id: true, sku: true, name: true, currentStock: true },
            })
          : [];
        const received = inserted.filter((product) => product.currentStock > 0);
        if (received.length) {
          await tx.inventoryMovement.createMany({
            data: received.map((product) => ({
              company,
              sku: product.sku,
              productId: product.id,
              productName: product.name,
              type: 'RECEIVE',
              quantity: product.currentStock,
              previousStock: 0,
              newStock: product.currentStock,
              remarks: 'Initial System Entry (Master Stock)',
              user: username,
            })),
          });
        }
        return { created: inserted.length, updated, unchanged };
      },
      30000,
    );
  }

  @Get('products/categories')
  findProductCategories(@Query('company') company: string) {
    return getProductCategories(this.prisma, company);
  }

  @Post('products/categories')
  @LegacySuperAdminOnly()
  createProductCategory(
    @Headers('x-company') company: string,
    @Body() input: unknown,
  ) {
    return saveProductCategory(this.prisma, company, input);
  }

  @Patch('products/categories/:id')
  @LegacySuperAdminOnly()
  changeProductCategory(
    @Headers('x-company') company: string,
    @Param('id') id: string,
    @Body() input: unknown,
  ) {
    return saveProductCategory(this.prisma, company, input, id);
  }

  @Delete('products/categories/:id')
  @LegacySuperAdminOnly()
  removeProductCategory(
    @Headers('x-company') company: string,
    @Param('id') id: string,
    @Body() input: unknown,
  ) {
    return deleteProductCategory(this.prisma, company, id, input);
  }

  @Get('products/supplier-options')
  async productSupplierOptions(@Query('company') company: string) {
    if (!company) return [];
    return this.prisma.supplier.findMany({
      where: { company },
      orderBy: [{ legalName: 'asc' }, { id: 'asc' }],
      select: { id: true, legalName: true, tradeName: true },
    });
  }

  @Patch('products/:id')
  @LegacyCompanyRecord('product')
  async updateProduct(@Param('id') id: string, @Body() data: any) {
    // Strip all non-schema or immutable parameters to prevent Prisma validation crashes
    const {
      id: _id,
      username,
      initialQuantity,
      warehouseId,
      batchNumber,
      expirationDate,
      previousImageUrl,
      currentStock,
      ...cleanData
    } = data;
    delete (cleanData as Record<string, unknown>).expiryControlled;
    delete (cleanData as Record<string, unknown>).serialControlled;
    delete (cleanData as Record<string, unknown>).preferredSupplier;
    delete (cleanData as Record<string, unknown>).parentProduct;
    delete (cleanData as Record<string, unknown>).childProducts;
    delete (cleanData as Record<string, unknown>).productCategory;

    if (cleanData.createdAt)
      cleanData.createdAt = new Date(cleanData.createdAt);
    if (cleanData.deletedAt)
      cleanData.deletedAt = new Date(cleanData.deletedAt);
    if (cleanData.sellingPrice !== undefined)
      cleanData.sellingPrice = parseFloat(cleanData.sellingPrice) || 0;
    const input = object(cleanData);
    const categoryInput = {
      category: input.category,
      productCategoryId: input.productCategoryId,
    };
    delete input.category;
    delete input.productCategoryId;
    if (input.purchasePrice !== undefined)
      input.purchasePrice = catalogPurchasePrice(input.purchasePrice);
    if (input.minQuantity !== undefined)
      input.minQuantity = catalogQuantity(input.minQuantity, 10);
    if (input.reorderLevel !== undefined)
      input.reorderLevel = catalogQuantity(input.reorderLevel, 20);
    return productCategoryTransaction(this.prisma, async (tx) => {
      const product = await tx.product.findUnique({
        where: { id: Number(id) },
      });
      if (!product) throw new NotFoundException('Product not found.');
      const workspace = (cleanData as Record<string, unknown>).company;
      if (workspace !== undefined && workspace !== product.company) {
        throw new BadRequestException(
          'A product cannot move to another workspace.',
        );
      }
      const details = await this.productDetails(
        tx,
        product.company,
        input,
        product.id,
      );
      const category = await itemCategory(
        tx,
        product.company,
        categoryInput,
        product,
      );
      if (currentStock !== undefined) {
        const quantity = Number(currentStock);
        if (
          (typeof currentStock !== 'number' &&
            typeof currentStock !== 'string') ||
          String(currentStock).trim() === '' ||
          !Number.isSafeInteger(quantity)
        ) {
          throw new BadRequestException(
            'Stock must be a non-negative whole quantity.',
          );
        }
        if (quantity !== product.currentStock) {
          await lockProduct(tx, product.company, product.id);
          await assertLegacyStockFloor(
            tx,
            product.company,
            product.id,
            'MASTER',
            quantity,
          );
          await this.assertUntrackedMutation(tx, product.company, product.id);
        }
        cleanData.currentStock = quantity;
      }
      return tx.product.update({
        where: { id: product.id },
        data: { ...input, ...details, ...category },
      });
    });
  }

  @Delete('products/:id')
  @LegacyCompanyRecord('product')
  async removeProduct(@Param('id') id: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const product = await tx.product.findUnique({
          where: { id: Number(id) },
        });
        if (!product) throw new NotFoundException('Product not found.');
        await this.assertUntrackedMutation(tx, product.company, product.id);
        if (
          await tx.customerOrderLine.count({
            where: {
              productId: product.id,
              order: { company: product.company },
            },
          })
        ) {
          throw new ConflictException(
            'A product with fulfillment order history cannot be deleted.',
          );
        }
        return tx.product.delete({ where: { id: product.id } });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ==========================================
  // 2. INVENTORY MOVEMENTS (Ledger)
  // ==========================================
  @Post('inventory-movements')
  async createMovement(@Body() data: any) {
    const movement = object(data);
    await this.assertUntrackedMutation(
      this.prisma,
      typeof movement.company === 'string' ? movement.company : '',
      Number(movement.productId),
    );
    return this.prisma.inventoryMovement.create({
      data: {
        productId: data.productId,
        productName: data.productName,
        sku: data.sku,
        type: data.type,
        quantity: data.quantity,
        previousStock: data.previousStock,
        newStock: data.newStock,
        reference: data.reference,
        remarks: data.remarks,
        user: data.user,
        company: data.company,
        date: new Date(),
        batchNumber: data.batchNumber || null,
        expirationDate: data.expirationDate ? new Date(data.expirationDate).toISOString() : null,
        warehouseId: data.warehouseId ? parseInt(data.warehouseId) : null,
        employeeId: data.employeeId ? parseInt(data.employeeId) : null,
      }
    });
  }

  @Get('inventory-movements')
  async findAllMovements(@Query('company') company: string) {
    return withCompanyRows(this.prisma, company, (tx) => tx.inventoryMovement.findMany({
      where: { company },
      orderBy: { date: 'desc' },
      include: {
        warehouse: true,
        employee: { select: { id: true, employeeId: true, firstName: true, middleName: true, lastName: true } },
      },
    }));
  }

  @Delete('inventory-movements/clear/:company')
  async clearHistory(@Param('company') company: string) {
    return this.prisma.inventoryMovement.deleteMany({ where: { company } });
  }

  // ==========================================
  // 3. WAREHOUSE DIRECTORY
  // ==========================================
  @Post('warehouses')
  async createWarehouse(@Body() data: any) {
    return this.prisma.warehouse.create({
      data: {
        company: data.company,
        name: data.name,
        address: data.location || data.address || 'Not Specified',
        status: data.status || 'Active',
      }
    });
  }

  @Get('warehouses')
  @LegacyReadModules('purchasing', 'sales', 'importation')
  async findAllWarehouses(@Query('company') company: string) {
    if (!company) return [];
    return this.prisma.warehouse.findMany({ where: { company }, orderBy: { id: 'asc' } });
  }

  @Patch('warehouses/:id')
  @LegacyCompanyRecord('warehouse')
  async updateWarehouse(@Param('id') id: string, @Body() data: any) {
    return this.prisma.warehouse.update({
      where: { id: parseInt(id) },
      data: { name: data.name, address: data.location || data.address, status: data.status }
    });
  }

  @Delete('warehouses/:id')
  @LegacyCompanyRecord('warehouse')
  async removeWarehouse(@Param('id') id: string) {
    const wId = parseInt(id);
    return await this.prisma.$transaction(
      async (tx) => {
        if (
          (await tx.warehouseBin.count({ where: { warehouseId: id } })) ||
          (await tx.warehouseLot.count({ where: { warehouseId: id } }))
        ) {
          throw new ConflictException(
            'This warehouse has bin or lot history and cannot be deleted.',
          );
        }
        await tx.inventoryMovement.updateMany({
          where: { warehouseId: wId },
          data: {
            warehouseId: null,
            remarks: 'Facility Deleted (Archived Record)',
          },
        });
        await tx.warehouseStock.deleteMany({
          where: { warehouseId: id },
        });
        return tx.warehouse.delete({ where: { id: wId } });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ==========================================
  // 4. WAREHOUSE STOCK (Live Hub Balances)
  // ==========================================
  @Post('warehouse-stock')
  async assignStock(@Body() body: unknown) {
    const data = object(body);
    const safeProductId = Number(data.productId);
    const safeWarehouseId = String(data.warehouseId);
    const safeQuantity = Number(data.quantity);
    if (
      !Number.isSafeInteger(safeProductId) ||
      safeProductId < 1 ||
      !Number.isSafeInteger(safeQuantity) ||
      (typeof data.quantity !== 'number' &&
        typeof data.quantity !== 'string') ||
      String(data.quantity).trim() === '' ||
      typeof data.company !== 'string' ||
      !data.company.trim() ||
      safeWarehouseId === 'MASTER'
    ) {
      throw new BadRequestException(
        'A product, workspace, warehouse and whole stock quantity are required.',
      );
    }
    const company = data.company;
    return this.prisma.$transaction(
      async (tx) => {
        const product = await lockProduct(tx, company, safeProductId);
        await validateLocation(tx, company, safeWarehouseId);
        const existingStock = await tx.warehouseStock.findUnique({
          where: {
            warehouseId_productId: {
              warehouseId: safeWarehouseId,
              productId: safeProductId,
            },
          },
        });
        if (existingStock && existingStock.company !== company)
          throw new ConflictException(
            'Warehouse balance belongs to another workspace.',
          );
        const quantity = (existingStock?.quantity ?? 0) + safeQuantity;
        await assertLegacyStockFloor(
          tx,
          company,
          safeProductId,
          safeWarehouseId,
          quantity,
        );
        if (safeQuantity !== 0)
          await this.assertUntrackedMutation(tx, company, safeProductId);
        return tx.warehouseStock.upsert({
          where: {
            warehouseId_productId: {
              warehouseId: safeWarehouseId,
              productId: safeProductId,
            },
          },
          create: {
            company,
            warehouseId: safeWarehouseId,
            productId: safeProductId,
            sku: product.sku,
            quantity,
          },
          update: { quantity, lastUpdated: new Date() },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  @Get('warehouse-stock')
  async getStock(@Query('company') company: string) {
    if (!company) return [];
    return this.prisma.warehouseStock.findMany({ where: { company } });
  }

  @Delete('warehouse-stock/clear/:company')
  async clearAllHubStocks(@Param('company') company: string) {
    return this.prisma.$transaction(
      async (tx) => {
        if (
          await tx.warehouseLot.count({
            where: { company, warehouseId: { not: 'MASTER' } },
          })
        ) {
          throw new ConflictException(
            'Tracked warehouse stock must be adjusted through Warehouse Operations.',
          );
        }
        return tx.warehouseStock.deleteMany({ where: { company } });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

// ==========================================
  // 5. CUSTOMER CATEGORIES & AUTO-PRICING
  // ==========================================
  @Post('customer-categories')
  async createCustomerCategory(@Body() data: any) {
    const { company, name, markupPercent = 20 } = data; // Defaults to 20% markup if not provided

    try {
      return await this.prisma.$transaction(async (tx) => {
        // 1. Create the new customer category
        const category = await tx.customerCategory.create({
          data: {
            name: name,
            company: company,
          }
        });

        // 2. Fetch all products for this company
        const products = await tx.product.findMany({
          where: { company: company },
          select: { id: true, purchasePrice: true, sellingPrice: true }
        });

        if (products.length > 0) {
          // 3. Generate distinct price entries for the new tier
          const newTierPrices = products.map((p: any) => {
            const baseCost = Number(p.purchasePrice) || Number(p.sellingPrice) || 0;
            const generatedPrice = Number((baseCost * (1 + markupPercent / 100)).toFixed(2));

            return {
              company: company,
              categoryName: name, 
              productId: p.id,
              price: generatedPrice,
            };
          });

          // 4. Batch-save the new prices without touching existing category prices
          await tx.categoryPrice.createMany({
            data: newTierPrices,
            skipDuplicates: true, // Safely ignores if a price somehow already exists
          });
        }

        return { category, message: `Successfully created tier and generated prices for ${products.length} products.` };
      });
    } catch (error: any) {
      throw new Error(`Failed to create category and generate prices: ${error.message}`);
    }
  }
}

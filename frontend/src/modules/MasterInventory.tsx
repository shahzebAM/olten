import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ProductAverageCost, ProductCostHistory, ProductPostingAccounts } from './phase3/ProfilePanels';
import type { ProductPostingFields } from './phase3/ProfilePanels';
import { money } from './phase3/api';
import * as XLSX from 'xlsx';
import { getApiAuthHeaders, expireApiSession } from '../lib/apiSession';
import { productCategoryHierarchy } from '../lib/productCategoryHierarchy';
import type { ProductCategory, ProductCategoryDraft, ProductCategoryRow } from '../lib/productCategoryHierarchy';
import ProductCategoryManager from './ProductCategoryManager';
import ProductCategoryDelete from './ProductCategoryDelete';
import './catalog-customer-workspace.css';

// --- INTERFACES ---
interface Product { 
  id: number; 
  company: string; 
  name: string; 
  sku: string; 
  category: string; 
  productCategoryId?: string | null;
  purchasePrice: number | string | null;
  landedCostReference?: number | string | null;
  sellingPrice: number | string; 
  categoryPrices?: Record<string, number | string>; 
  minQuantity: number; 
  reorderLevel: number; 
  unit: string; 
  isActive: boolean; 
  vatSetting: string; 
  imageUrl: string; 
  barcode: string; 
  currentStock: number; 
  cmdn?: string | null;
  manufacturerPartNumber?: string | null;
  purchaseDescription?: string | null;
  salesDescription?: string | null;
  preferredSupplierId?: string | null;
  parentProductId?: number | null;
  itemNotes?: string | null;
  customFields?: Record<string, string> | null;
  createdAt: string; 
  deletedAt: string | null; 
}

interface Movement { 
  id: string; 
  productId: number; 
  productName: string; 
  sku: string; 
  type: 'RECEIVE' | 'ISSUE' | 'ADJUST' | 'RETURN' | 'TRANSFER' | 'DELETE'; 
  quantity: number; 
  previousStock: number; 
  newStock: number; 
  reference: string; 
  remarks: string; 
  date: string; 
  user: string; 
  warehouseId?: string; 
  batchNumber?: string | null; 
  expirationDate?: string | null; 
  warehouse?: { id: number; name: string; }; 
}

interface Warehouse { 
  id: string; 
  name: string; 
  address: string; 
  status: string; 
}

interface WarehouseStock { 
  id: string; 
  warehouseId: string; 
  productId: number; 
  sku: string; 
  quantity: number; 
}

interface CustomerCategory { 
  id: string; 
  name: string; 
}

type SupplierOption = { id: string; legalName: string; tradeName?: string | null };
type ItemCustomField = { name: string; value: string };

function ItemField({ label, children, wide = false }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return <label className={`item-editor-field${wide ? ' item-editor-wide' : ''}`}><span>{label}</span>{children}</label>;
}

function productCategoryName(value: string, categories: string[]) {
  const name = value.trim();
  if (!name) return 'General';
  if (categories.includes(value)) return value;
  if (categories.includes(name)) return name;
  const match = name.toLowerCase();
  return ['General', ...categories].find((category) => category.trim().toLowerCase() === match) ?? name;
}

const legacyCategoryKey = (name: string) => `legacy:${name}`;

function ProductCategoryField({ categories, legacyNames, value, categoryId, onChange }: {
  categories: ProductCategoryRow[];
  legacyNames: string[];
  value: string;
  categoryId?: string | null;
  onChange: (name: string, id: string | null) => void;
}) {
  const [newCategory, setNewCategory] = useState<string | null>(null);
  const roots = categories.filter((category) => category.parentId === null);
  const names = Array.from(new Set(['General', ...roots.map((category) => category.name), ...legacyNames]));
  const legacyOptions = names.filter((name) => !roots.some((category) => category.name === name));
  const selected = categories.find((category) => category.id === categoryId)
    ?? roots.find((category) => category.name === value);

  return (
    <div className="item-editor-category">
      <ItemField label="Category">
        <select aria-label="Category" value={newCategory !== null ? '' : selected?.id ?? legacyCategoryKey(value || 'General')} onChange={(event) => {
          const key = event.target.value;
          setNewCategory(key === '' ? '' : null);
          const category = categories.find((row) => row.id === key);
          onChange(category?.name ?? key.slice('legacy:'.length), category?.id ?? null);
        }}>
          <option value="">Add new category…</option>
          {categories.map((category) => <option key={category.id} value={category.id}>{category.path}</option>)}
          {legacyOptions.map((name) => <option key={name} value={legacyCategoryKey(name)}>{name}</option>)}
        </select>
      </ItemField>
      {newCategory !== null && (
        <ItemField label="New category name">
          <input list="category-options" required pattern={'.*\\S.*'} value={newCategory} onChange={(event) => {
            const name = event.target.value;
            setNewCategory(name);
            const category = productCategoryName(name, names);
            onChange(category, roots.find((row) => row.name === category)?.id ?? null);
          }} />
        </ItemField>
      )}
      <datalist id="category-options">
        {names.map((category) => <option key={category} value={category} />)}
      </datalist>
    </div>
  );
}

const itemPercent = new Intl.NumberFormat('en-PH', { style: 'percent', maximumFractionDigits: 2 });

interface ImportReceipt {
  id: string;
  goodsReceiptId: string;
  poNumber: string;
  osReference: string;
  status: string;
  supplierName: string;
  items: { id: string; productId: number; sku: string; productName: string; confirmedQty: number;
    batchNumber?: string | null; expirationDate?: string | null }[];
}

// --- PERSISTENT CACHE & VAULT ---
let globalImageVault: Record<string, string> = {}; 
let currentValidImages: Record<string, string> = {};
let deletedImageVault: Record<string, string> = {}; 

export default function MasterInventory({ selectedCompany, loginUsername, API_BASE_URL, onLogout, onBack, canManageInventory = false, canFinance = false, canViewPostingAccounts = false, canEditPostingAccounts = false }: any) {
  const [costHistoryProduct, setCostHistoryProduct] = useState<Product | null>(null);
  const isAuthorizedAdmin = canManageInventory === true;

  const [activeView, setActiveView] = useState<'products' | 'movements' | 'warehouses' | 'receiving'>('products');
  const [products, setProducts] = useState<Product[]>([]);
  const [categoryData, setCategoryData] = useState<{ company: string; rows: ProductCategory[] } | null>(null);
  const [manageCategories, setManageCategories] = useState(false);
  const [deletingCategory, setDeletingCategory] = useState(false);
  const categoryRevision = useRef(0);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [hubStock, setHubStock] = useState<WarehouseStock[]>([]);
  const [warehouseStockAvailableFor, setWarehouseStockAvailableFor] = useState<string | null>(null);
  const [purchaseOrders, setPurchaseOrders] = useState<any[]>([]);
  const [importReceipts, setImportReceipts] = useState<ImportReceipt[]>([]);
  const [importReceivingError, setImportReceivingError] = useState('');
  const [customerCategories, setCustomerCategories] = useState<CustomerCategory[]>([]);
  
  const [selectedProductIds, setSelectedProductIds] = useState<number[]>([]);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string, type: 'success' | 'error' } | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
 const [searchQuery, setSearchQuery] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  // --- NEW: PAGINATION STATE ---
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 50;



  // --- FILTERS ---
  const [selectedHubFilter, setSelectedHubFilter] = useState<string>('ALL');
  const [warehouseSearchQuery, setWarehouseSearchQuery] = useState('');
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('ALL');
  const [selectedPricingTierFilter, setSelectedPricingTierFilter] = useState<string>('');

  function catalogPrice(product: Product) {
    const price = selectedPricingTierFilter
      ? product.categoryPrices?.[selectedPricingTierFilter]
      : product.sellingPrice;
    return Number(price ?? 0);
  }

  const workspaceCategories = categoryData && categoryData.company === selectedCompany ? categoryData.rows : undefined;
  const categories = productCategoryHierarchy(workspaceCategories ?? []);
  const categoriesById = new Map(categories.map((category) => [category.id, category]));
  const rootCategoriesByName = new Map(categories.filter((category) => category.parentId === null).map((category) => [category.name, category]));
  const categoryFor = (product: Product) => categoriesById.get(product.productCategoryId ?? '') ?? rootCategoriesByName.get(product.category);
  const legacyCategories = Array.from(new Set(products.filter((product) => !categoryFor(product)).map((product) => product.category).filter((name) => name.trim()))).sort();

  // Reset pagination back to page 1 whenever you search or switch tabs
  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, selectedCategoryFilter, selectedPricingTierFilter, selectedHubFilter, activeView]);

  // --- MODAL CONTROLLERS ---
  const [activeWarehouseModal, setActiveWarehouseModal] = useState<'REGISTER' | 'ADJUST' | 'TRANSFER' | null>(null);
  const [ledgerFilterType, setLedgerFilterType] = useState('ALL');
  const [ledgerStartDate, setLedgerStartDate] = useState('');
  const [ledgerEndDate, setLedgerEndDate] = useState('');

  const [productModal, setProductModal] = useState<{ isOpen: boolean; editingId: number | null }>({ isOpen: false, editingId: null });
  const [supplierOptions, setSupplierOptions] = useState<{ company: string; rows: SupplierOption[]; error: boolean } | null>(null);
  const [txModal, setTxModal] = useState<{ isOpen: boolean; products: Product[]; type: 'RECEIVE' | 'ISSUE' | 'ADJUST' | 'RETURN' }>({ isOpen: false, products: [], type: 'RECEIVE' });
  const [bulkPricingModal, setBulkPricingModal] = useState({ isOpen: false, tier: '', percentage: '' });

  // --- RECEIVING MODAL STATES ---
  const [placementPo, setPlacementPo] = useState<any>(null);
  const [placementDestinations, setPlacementDestinations] = useState<Record<string, string>>({});

 const initialProductForm: any = { name: '', sku: '', cmdn: '', category: 'General', purchasePrice: '', sellingPrice: 0, categoryPrices: {}, minQuantity: 10, reorderLevel: 20, unit: 'pcs', isActive: true, vatSetting: 'Vatable', imageUrl: '', barcode: '', previousImageUrl: '', initialQuantity: 0, warehouseId: '', batchNumber: '', expirationDate: '', manufacturerPartNumber: '', purchaseDescription: '', salesDescription: '', preferredSupplierId: '', parentProductId: '', itemNotes: '', customFields: [] };
  const [productForm, setProductForm] = useState(initialProductForm);
  const [txForm, setTxForm] = useState({ reference: '', remarks: '', batchNumber: '', expirationDate: '' });
  
  const [movForm, setMovForm] = useState({ sourceId: '', destId: '' });
  const [movQtys, setMovQtys] = useState<Record<number, string>>({});
  
  const [editingWarehouseId, setEditingWarehouseId] = useState<string | null>(null);
  const [warehouseForm, setWarehouseForm] = useState({ name: '', address: '', status: 'Active' });

  const [directStockForm, setDirectStockForm] = useState({ warehouseId: '', productId: '', quantity: '' });
  const [productSearchTerm, setProductSearchTerm] = useState('');
  const [isProductDropdownOpen, setIsProductDropdownOpen] = useState(false);

  const [hubTransferForm, setHubTransferForm] = useState({ sourceId: '', destId: '', productId: '', quantity: '' });
  const [hubTransferSearch, setHubTransferSearch] = useState('');
  const [isHubDropdownOpen, setIsHubDropdownOpen] = useState(false);
  const [expandedWarehouseId, setExpandedWarehouseId] = useState<string | null>(null);
  const [localAccordionSearch, setLocalAccordionSearch] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!productModal.isOpen) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/products/supplier-options?company=${encodeURIComponent(selectedCompany)}`, {
          headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany },
          signal: controller.signal,
        });
        if (response.status === 401) expireApiSession();
        if (!response.ok) throw new Error('Supplier options could not be loaded.');
        const rows: SupplierOption[] = await response.json();
        if (!controller.signal.aborted) setSupplierOptions({ company: selectedCompany, rows, error: false });
      } catch {
        if (!controller.signal.aborted) setSupplierOptions({ company: selectedCompany, rows: [], error: true });
      }
    })();
    return () => controller.abort();
  }, [API_BASE_URL, productModal.isOpen, selectedCompany]);

  const showToast = (message: string, type: 'success' | 'error') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  const updateImageVault = (data: Product[]) => {
    data.forEach(p => {
      if (!p.sku) return;
      const current = currentValidImages[p.sku];
      if ((!p.imageUrl || !p.imageUrl.startsWith('data:image')) && current) globalImageVault[p.sku] = current;
      else if (p.imageUrl && p.imageUrl.startsWith('data:image')) {
        if (current && current !== p.imageUrl) globalImageVault[p.sku] = current;
        currentValidImages[p.sku] = p.imageUrl;
      }
    });
  };

  const fetchAllData = useCallback(async () => {
    const revision = categoryRevision.current;
    try {
      const [prodRes, movRes, whRes, stkRes, poRes, catRes, grnRes, taxonomyRes] = await Promise.all([
        fetch(`${API_BASE_URL}/products?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/inventory-movements?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/warehouses?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/warehouse-stock?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/procurement/purchase-orders?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/sales/customer-categories?company=${encodeURIComponent(selectedCompany)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } }),
        fetch(`${API_BASE_URL}/importation/receiving-queue`, {
          headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany },
        }).catch(() => null),
        fetch(`${API_BASE_URL}/products/categories?company=${encodeURIComponent(selectedCompany)}`, {
          headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany },
        }).catch(() => null),
      ]);
      
      let productsList: Product[] = [];
      if (prodRes.ok) { 
        productsList = await prodRes.json(); 
        updateImageVault(productsList); 
      }
      if (movRes.ok) setMovements(await movRes.json());
      if (whRes.ok) setWarehouses(await whRes.json());
      if (stkRes.ok) setHubStock(await stkRes.json());
      setWarehouseStockAvailableFor(whRes.ok && stkRes.ok ? selectedCompany : null);
      if (poRes.ok) setPurchaseOrders(await poRes.json());
      if (taxonomyRes?.ok) {
        const rows: ProductCategory[] = await taxonomyRes.json();
        if (revision === categoryRevision.current) setCategoryData({ company: selectedCompany, rows });
      }
      if (grnRes?.ok) {
        setImportReceipts(await grnRes.json());
        setImportReceivingError('');
      } else {
        setImportReceipts([]);
        setImportReceivingError('Import receipt queue could not be loaded. Refresh before placing imported goods.');
        if (grnRes?.status === 401) expireApiSession();
      }
      
      if (catRes.ok) {
        const categories = await catRes.json();
        setCustomerCategories(categories);

        try {
            const pricePromises = categories.map(async (cat: any) => {
                const res = await fetch(`${API_BASE_URL}/sales/category-prices?company=${encodeURIComponent(selectedCompany)}&categoryName=${encodeURIComponent(cat.name)}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany } });
                if (res.ok) {
                    const data = await res.json();
                    return { catName: cat.name, data: Array.isArray(data) ? data : (data.data || []) };
                }
                return { catName: cat.name, data: [] };
            });

            const categoryPriceResults = await Promise.all(pricePromises);
            const priceMap: Record<number, Record<string, number>> = {};
            
            categoryPriceResults.forEach(result => {
                result.data.forEach((p: any) => {
                    const pid = Number(p.productId || p.product?.id);
                    if (!isNaN(pid) && pid > 0) {
                        if (!priceMap[pid]) priceMap[pid] = {};
                        priceMap[pid][result.catName] = Number(p.price);
                    }
                });
            });
            
            productsList = productsList.map(prod => ({
                ...prod,
                categoryPrices: priceMap[Number(prod.id)] || {}
            }));
        } catch(e) {
            console.error("Error fetching category prices", e);
        }
      }
      if (revision === categoryRevision.current) setProducts(productsList);
    } catch (e) { 
      setWarehouseStockAvailableFor(null);
      console.error("API Error", e); 
    }
  }, [API_BASE_URL, selectedCompany]);

  useEffect(() => { fetchAllData(); }, [fetchAllData]);

  async function categoryRequest<T>(method: 'POST' | 'PATCH' | 'DELETE', body: unknown, id?: string): Promise<T> {
    const headers: Record<string, string> = { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' };
    const response = await fetch(`${API_BASE_URL}/products/categories${id ? '/' + encodeURIComponent(id) : ''}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    if (response.status === 401 && headers.Authorization === getApiAuthHeaders().Authorization) expireApiSession();
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      throw new Error(typeof failure?.message === 'string' ? failure.message : 'Could not apply the category change.');
    }
    return response.json();
  }

  const saveCategory = async (draft: Partial<ProductCategoryDraft> & { beforeId?: string | null }, id?: string) => {
    const { siblingPositions, ...saved } = await categoryRequest<ProductCategory & {
      siblingPositions?: { id: string; position: number }[];
    }>(id ? 'PATCH' : 'POST', draft, id);
    const positions = new Map(siblingPositions?.map(({ id: siblingId, position }) => [siblingId, position]));
    categoryRevision.current++;
    setCategoryData((previous) => {
      const rows = previous && previous.company === selectedCompany ? previous.rows : [];
      return {
        company: selectedCompany,
        rows: [
          ...rows.filter((row) => row.id !== saved.id).map((row) => ({ ...row, position: positions.get(row.id) ?? row.position })),
          { ...rows.find((row) => row.id === saved.id), ...saved },
        ],
      };
    });
    const previousCategory = id ? categoriesById.get(id) : undefined;
    if (previousCategory && (saved.name !== previousCategory.name || saved.parentId !== previousCategory.parentId)) {
      setProducts((previous) => previous.map((product) => (
        product.productCategoryId === id ||
        (!product.productCategoryId && previousCategory.parentId === null && product.category === previousCategory.name)
          ? { ...product, productCategoryId: saved.id, category: saved.name }
          : product
      )));
    }
  };

  const deleteCategory = async (category: ProductCategoryRow, replacementId: string | null) => {
    setDeletingCategory(true);
    try {
      const result = await categoryRequest<{ id: string; movedProducts: number }>('DELETE', { replacementId }, category.id);
      const replacement = replacementId ? categoriesById.get(replacementId) : undefined;
      categoryRevision.current++;
      setCategoryData((previous) => {
        if (!previous || previous.company !== selectedCompany) return previous;
        return {
          ...previous,
          rows: previous.rows.filter((row) => row.id !== result.id).map((row) => (
            row.id === replacementId && row.productCount !== undefined
              ? { ...row, productCount: row.productCount + result.movedProducts }
              : row
          )),
        };
      });
      if (replacement) setProducts((previous) => previous.map((product) => (
        product.productCategoryId === result.id ||
        (!product.productCategoryId && category.parentId === null && product.category === category.name)
          ? { ...product, productCategoryId: replacement.id, category: replacement.name }
          : product
      )));
      setSelectedCategoryFilter((current) => current === result.id ? 'ALL' : current);
    } catch (error) {
      await fetchAllData();
      throw error;
    } finally {
      setDeletingCategory(false);
    }
  };

  const pendingReceivables = [
    ...purchaseOrders.filter(po => !po.importManaged && (po.status === 'Received' || po.status === 'Partially Received')),
    ...importReceipts,
  ];

  const toggleSelection = (id: number) => setSelectedProductIds((prev: number[]) => prev.includes(id) ? prev.filter(pid => pid !== id) : [...prev, id]);
  const toggleSelectAll = (filtered: Product[]) => {
    if (selectedProductIds.length === filtered.length) setSelectedProductIds([]);
    else setSelectedProductIds(filtered.map(p => p.id));
  };

  const handleDeleteProducts = async (ids: number[]) => {
    if (!isAuthorizedAdmin) return showToast("Super Admin access is required to delete products here.", "error");
    if (!window.confirm(`Are you sure you want to permanently delete ${ids.length} product(s)? This will also erase their entire movement history and stock records.`)) return;
    
    setIsProcessing(true);
    try {
      await Promise.all(ids.map(id => fetch(`${API_BASE_URL}/products/${id}`, { headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany }, method: 'DELETE' })));
      
      setProducts(prev => prev.filter(p => !ids.includes(p.id)));
      setSelectedProductIds(prev => prev.filter(id => !ids.includes(id)));
      showToast(`Successfully deleted ${ids.length} product(s).`, "success");
      
      ids.forEach(id => {
        const prod = products.find(p => p.id === id);
        if (prod && prod.sku) {
           delete globalImageVault[prod.sku];
           delete deletedImageVault[prod.sku];
        }
      });
    } catch (e) {
      showToast("Failed to delete some products. They may be locked.", "error");
    } finally {
      setIsProcessing(false);
    }
  };

  const openTx = (prods: Product[], type: string) => {
    setTxModal({ isOpen: true, products: prods, type: type as any });
    setTxForm({ reference: '', remarks: '', batchNumber: '', expirationDate: '' });
    
    let initialSource = '';
    let initialDest = '';
    
    if (type === 'RECEIVE') { initialSource = 'EXTERNAL'; initialDest = 'MASTER'; }
    if (type === 'RETURN') { initialSource = 'MASTER'; }
    if (type === 'ISSUE') { initialDest = 'EXTERNAL'; }

    setMovForm({ sourceId: initialSource, destId: initialDest });
    
    const initialQtys: Record<number, string> = {};
    prods.forEach(p => {
      initialQtys[p.id] = type === 'ADJUST' ? String(p.currentStock) : '';
    });
    setMovQtys(initialQtys);
  };

  const openBulkTx = (type: any) => {
    const prods = products.filter(p => selectedProductIds.includes(p.id));
    openTx(prods, type);
  };

  const handleModalImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;
        const maxDim = 1200; 

        if (width > maxDim || height > maxDim) {
          if (width > height) { height = Math.round((height * maxDim) / width); width = maxDim; } 
          else { width = Math.round((width * maxDim) / height); height = maxDim; }
        }
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          const compressedBase64 = canvas.toDataURL('image/jpeg', 0.85);
          setProductForm((prev: any) => ({ ...prev, imageUrl: compressedBase64 }));
        }
      };
      img.src = event.target?.result as string;
    };
    reader.readAsDataURL(file);
  };

  const handleProductSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const choosePostingAccounts = productModal.editingId === null && canViewPostingAccounts && canEditPostingAccounts &&
      submitter instanceof HTMLButtonElement && submitter.name === 'choosePostingAccounts';
    const customFields = (productForm.customFields as ItemCustomField[]).filter(({ name, value }) => name.trim() || value.trim());
    const customNames = new Set(customFields.map(({ name }) => name.trim()));
    if (customNames.has('') || customNames.size !== customFields.length) {
      showToast('Give each custom field a unique name.', 'error');
      return;
    }
    setIsProcessing(true);
    
    const cleanPayload: any = {
      name: productForm.name,
      sku: productForm.sku,
      cmdn: productForm.cmdn || null, // <--- ADD THIS LINE
      category: productForm.category || 'General',
      ...(productForm.productCategoryId !== undefined && { productCategoryId: productForm.productCategoryId }),
      purchasePrice: productForm.purchasePrice === '' || productForm.purchasePrice == null ? null : Number(productForm.purchasePrice),
      sellingPrice: parseFloat(String(productForm.sellingPrice)) || 0,
      minQuantity: productForm.minQuantity === '' ? 10 : Number(productForm.minQuantity ?? 10),
      reorderLevel: productForm.reorderLevel === '' ? 20 : Number(productForm.reorderLevel ?? 20),
      unit: productForm.unit || 'pcs',
      isActive: productForm.isActive !== false,
      vatSetting: productForm.vatSetting || 'NONE',
      imageUrl: productForm.imageUrl || null,
      barcode: productForm.barcode || productForm.sku.toUpperCase(),
      company: selectedCompany,
      manufacturerPartNumber: productForm.manufacturerPartNumber?.trim() || null,
      purchaseDescription: productForm.purchaseDescription?.trim() || null,
      salesDescription: productForm.salesDescription?.trim() || null,
      preferredSupplierId: productForm.preferredSupplierId || null,
      parentProductId: productForm.parentProductId ? Number(productForm.parentProductId) : null,
      itemNotes: productForm.itemNotes?.trim() || null,
      customFields: customFields.length ? Object.fromEntries(customFields.map(({ name, value }) => [name.trim(), value])) : null,
    };

    if (productModal.editingId) {
      const current = products.find(({ id }) => id === productModal.editingId);
      if (current && cleanPayload.parentProductId === (current.parentProductId ?? null)) delete cleanPayload.parentProductId;
      if (current && cleanPayload.preferredSupplierId === (current.preferredSupplierId ?? null)) delete cleanPayload.preferredSupplierId;
    } else {
      cleanPayload.initialQuantity = parseInt(String(productForm.initialQuantity)) || 0;
      cleanPayload.batchNumber = productForm.batchNumber || null;
      cleanPayload.expirationDate = productForm.expirationDate || null;
      cleanPayload.username = loginUsername;
    }

    if (cleanPayload.sku) {
  if (cleanPayload.imageUrl) {
    globalImageVault[cleanPayload.sku] = cleanPayload.imageUrl;
  } else {
    delete globalImageVault[cleanPayload.sku];
  }
  // Always clear the temporary deleted memory on a successful save
  delete deletedImageVault[cleanPayload.sku]; 
}

    const rawPricesToSave = productForm.categoryPrices || {};
    const sanitizedPricesToSave: Record<string, number> = {};
    
    Object.keys(rawPricesToSave).forEach(cat => {
        if (rawPricesToSave[cat] !== '' && rawPricesToSave[cat] !== null && rawPricesToSave[cat] !== undefined) {
           const val = parseFloat(String(rawPricesToSave[cat]));
           if (!isNaN(val)) sanitizedPricesToSave[cat] = val;
        }
    });

    const tempId = productModal.editingId || Date.now();
    
    setProducts((prev: Product[]) => {
      if (productModal.editingId) {
        return prev.map(p => p.id === tempId ? { ...p, ...cleanPayload, categoryPrices: sanitizedPricesToSave } as Product : p);
      }
      return [{ ...cleanPayload, id: tempId, currentStock: cleanPayload.initialQuantity || 0, categoryPrices: sanitizedPricesToSave } as Product, ...prev];
    });

    try {
        const url = productModal.editingId ? `${API_BASE_URL}/products/${productModal.editingId}` : `${API_BASE_URL}/products`;
        const res = await fetch(url, { 
          method: productModal.editingId ? 'PATCH' : 'POST', 
          headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanPayload) 
        });
        if (!res.ok) {
          const failure = [400, 409].includes(res.status) ? await res.json().catch(() => null) : null;
          throw new Error(typeof failure?.message === 'string' ? failure.message : `Product sync failed (${res.status})`);
        }
        
        const resData = await res.json();
        const finalProductId = Number(productModal.editingId || resData.id || tempId);
        
        if (Object.keys(sanitizedPricesToSave).length > 0) {
            const pricePromises = Object.entries(sanitizedPricesToSave).map(([catName, price]) => {
                return fetch(`${API_BASE_URL}/sales/category-prices/bulk`, {
                    method: 'POST', 
                    headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ 
                        company: selectedCompany, 
                        categoryName: catName, 
                        prices: [{ productId: finalProductId, price: Number(price) }] 
                    })
                });
            });
            await Promise.allSettled(pricePromises);
        }
        
        showToast("Product and pricing successfully saved.", "success");
        if (choosePostingAccounts && Number.isSafeInteger(resData.id) && resData.id > 0) {
          setProducts((previous) => previous.map((item) => item.id === tempId ? { ...item, ...resData, categoryPrices: sanitizedPricesToSave } : item));
          setProductModal({ isOpen: true, editingId: finalProductId });
        } else {
          setProductModal({ isOpen: false, editingId: null });
          setProductForm(initialProductForm);
        }
        
        setTimeout(async () => {
            await fetchAllData(); 
            setIsProcessing(false);
        }, 1000);
        
    } catch (error: any) { 
        showToast(`Sync Error: ${error.message}`, "error"); 
        await fetchAllData(); 
        setIsProcessing(false);
    }
  };

  const handleBulkPricingSubmit = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!bulkPricingModal.tier || !bulkPricingModal.percentage) return showToast("Please fill all required fields.", "error");

      const pct = parseFloat(bulkPricingModal.percentage);
      if (isNaN(pct)) return showToast("Please enter a valid percentage number.", "error");

      if (!window.confirm(`Adjust all product prices for the "${bulkPricingModal.tier}" tier by ${pct}%?`)) return;

      setIsProcessing(true);

      const payload = products.map(p => {
          let basePrice = Number(p.categoryPrices?.[bulkPricingModal.tier]);
          if (isNaN(basePrice) || basePrice <= 0) {
              basePrice = Number(p.purchasePrice) || 0;
          }
          
          const newPrice = basePrice > 0 ? basePrice * (1 + (pct / 100)) : 0;
          return { productId: Number(p.id), price: Number(newPrice.toFixed(2)) };
      }).filter(item => item.price > 0);

      if (payload.length === 0) {
          setIsProcessing(false);
          return showToast("No items with a non-zero base price were found to adjust.", "error");
      }

      setProducts((prev: Product[]) => prev.map(p => {
          let basePrice = Number(p.categoryPrices?.[bulkPricingModal.tier]);
          if (isNaN(basePrice) || basePrice <= 0) {
              basePrice = Number(p.purchasePrice) || 0;
          }
          const newPrice = basePrice > 0 ? basePrice * (1 + (pct / 100)) : 0;
          if (newPrice > 0) {
              return { ...p, categoryPrices: { ...(p.categoryPrices || {}), [bulkPricingModal.tier]: Number(newPrice.toFixed(2)) } };
          }
          return p;
      }));

      try {
          const res = await fetch(`${API_BASE_URL}/sales/category-prices/bulk`, {
              method: 'POST',
              headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
              body: JSON.stringify({ 
                company: selectedCompany, 
                categoryName: bulkPricingModal.tier, 
                prices: payload 
              })
          });

          if (!res.ok) throw new Error(`Server returned error ${res.status}`);
          
          showToast(`Applied ${pct}% adjustment to ${payload.length} products in ${bulkPricingModal.tier}.`, "success");
          setBulkPricingModal({ isOpen: false, tier: '', percentage: '' });
          
          setTimeout(async () => {
            await fetchAllData();
            setIsProcessing(false);
          }, 1000);
      } catch (err: any) {
          showToast(`Bulk Sync Error: ${err.message}`, "error");
          setIsProcessing(false);
          fetchAllData(); 
      }
  };

  const processDirectWarehouseAdjustment = async (warehouseId: string, prod: Product, deltaQty: number, remarks: string) => {
    setIsProcessing(true);
    const isAdd = deltaQty > 0;
    const absQty = Math.abs(deltaQty);

    const currentHubStock = hubStock.find(h => String(h.warehouseId) === String(warehouseId) && Number(h.productId) === Number(prod.id))?.quantity || 0;
    if (!isAdd && currentHubStock < absQty) { setIsProcessing(false); return showToast("Insufficient stock in this specific warehouse.", "error"); }

    setHubStock((prev: WarehouseStock[]) => {
      const next = [...prev];
      const idx = next.findIndex(h => String(h.warehouseId) === String(warehouseId) && Number(h.productId) === Number(prod.id));
      if (idx > -1) next[idx].quantity += deltaQty;
      else if (isAdd) next.push({ id: 'temp', warehouseId: warehouseId, productId: prod.id, sku: prod.sku, quantity: deltaQty });
      return next;
    });

    try {
      await Promise.all([
        fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: warehouseId, productId: prod.id, sku: prod.sku, quantity: deltaQty }) }),
        fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: 'ADJUST', quantity: absQty, previousStock: currentHubStock, newStock: currentHubStock + deltaQty, reference: 'Direct Hub Adjustment', remarks: remarks, user: loginUsername, company: selectedCompany, warehouseId: warehouseId }) })
      ]);
      showToast("Warehouse stock successfully adjusted.", "success");
      fetchAllData();
    } catch (e) { showToast("Failed to adjust warehouse stock.", "error"); fetchAllData(); } finally { setIsProcessing(false); }
  };

  const handlePlacePoItems = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!placementPo) return;
    setIsProcessing(true);

    if (placementPo.goodsReceiptId) {
      try {
        const response = await fetch(`${API_BASE_URL}/importation/receipts/${placementPo.goodsReceiptId}/place`, {
          method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
          body: JSON.stringify({ placements: placementPo.items.map((item: ImportReceipt['items'][number]) => ({
            receiptLineId: item.id, warehouseId: placementDestinations[item.id] || 'MASTER', quantity: item.confirmedQty,
          })) }),
        });
        if (response.status === 401) expireApiSession();
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Stock placement failed.');
        setPlacementPo(null);
        setPlacementDestinations({});
        showToast('QC accepted stock placed successfully.', 'success');
        await fetchAllData();
      } catch (error: unknown) {
        showToast(error instanceof Error ? error.message : 'Stock placement failed.', 'error');
      } finally { setIsProcessing(false); }
      return;
    }

    const apiPromises: Promise<any>[] = []; 
    let nextProducts = [...products];
    let nextHubStock = [...hubStock];

    try {
      for (const item of placementPo.items) {
        if (!item.confirmedQty || item.confirmedQty <= 0) continue;

        const prod = products.find(p => p.sku === item.sku || String(p.id) === String(item.productId));
        if (!prod) continue; 

        const destId = placementDestinations[item.id] || 'MASTER';
        const q = item.confirmedQty;
        
        let currentMasterStock = Number(prod.currentStock) || 0;
        const pIdx = nextProducts.findIndex(p => p.id === prod.id);

        if (destId === 'MASTER') {
          const prevMaster = currentMasterStock;
          currentMasterStock += q;
          if(pIdx > -1) nextProducts[pIdx].currentStock = currentMasterStock;
          
          apiPromises.push(fetch(`${API_BASE_URL}/products/${prod.id}`, { method: 'PATCH', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentStock: currentMasterStock }) }));
          apiPromises.push(fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: 'RECEIVE', quantity: q, previousStock: prevMaster, newStock: currentMasterStock, reference: placementPo.poNumber, remarks: `Supplier: ${placementPo.supplierName || 'Unknown'}`, user: loginUsername, company: selectedCompany, warehouseId: null }) }));
        } else {
          const dIdx = nextHubStock.findIndex(h => String(h.warehouseId) === String(destId) && Number(h.productId) === Number(prod.id));
          const prevHubStock = dIdx > -1 ? nextHubStock[dIdx].quantity : 0;
          const newHubStock = prevHubStock + q;

          if(dIdx > -1) nextHubStock[dIdx].quantity = newHubStock;
          else nextHubStock.push({ id: 'temp', warehouseId: destId, productId: prod.id, sku: prod.sku, quantity: q });

          apiPromises.push(fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: destId, productId: prod.id, sku: prod.sku, quantity: q }) }));
          apiPromises.push(fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: 'RECEIVE', quantity: q, previousStock: prevHubStock, newStock: newHubStock, reference: placementPo.poNumber, remarks: `Supplier: ${placementPo.supplierName || 'Unknown'}`, user: loginUsername, company: selectedCompany, warehouseId: destId }) }));
        }
      }

      apiPromises.push(fetch(`${API_BASE_URL}/procurement/purchase-orders/${placementPo.id}/status`, { 
        method: 'PATCH', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'Stocked', user: loginUsername })
      }));

      setProducts(nextProducts);
      setHubStock(nextHubStock);
      setPlacementPo(null);
      setPlacementDestinations({});
      showToast(`P.O. successfully routed to inventory.`, "success");

      await Promise.all(apiPromises);
      fetchAllData();

    } catch (e: any) { 
      showToast("Error placing stock.", "error"); 
    } finally { 
      setIsProcessing(false); 
    }
  };

  const handleDirectStockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directStockForm.warehouseId || !directStockForm.productId || !directStockForm.quantity || directStockForm.quantity === '0') {
      return showToast("Please enter a valid non-zero quantity.", "error");
    }
    const prod = products.find(p => String(p.id) === String(directStockForm.productId));
    if (!prod) return showToast("Selected product not found.", "error");
    
    await processDirectWarehouseAdjustment(directStockForm.warehouseId, prod, Number(directStockForm.quantity), 'Adjusted via Warehouse module');
    setDirectStockForm({ warehouseId: '', productId: '', quantity: '' });
    setProductSearchTerm('');
    setActiveWarehouseModal(null);
  };

  const handleHubTransferSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hubTransferForm.sourceId || !hubTransferForm.destId || !hubTransferForm.productId || !hubTransferForm.quantity || hubTransferForm.quantity === '0') return showToast("Please fill all fields with a valid quantity.", "error");
    if (hubTransferForm.sourceId === hubTransferForm.destId) return showToast("Source and Destination cannot be the same.", "error");
    
    const prod = products.find(p => String(p.id) === String(hubTransferForm.productId));
    if (!prod) return showToast("Product not found.", "error");

    const qty = Number(hubTransferForm.quantity);
    if (qty < 0) return showToast("Transfer quantity must be positive.", "error");

    const currentSourceStock = hubStock.find(h => String(h.warehouseId) === hubTransferForm.sourceId && Number(h.productId) === Number(prod.id))?.quantity || 0;
    if (currentSourceStock < qty) return showToast("Insufficient stock in Source Warehouse.", "error");

    setIsProcessing(true);
    setHubStock(prev => {
       const next = [...prev];
       const sIdx = next.findIndex(h => String(h.warehouseId) === hubTransferForm.sourceId && Number(h.productId) === Number(prod.id));
       if (sIdx > -1) next[sIdx].quantity -= qty;
       
       const dIdx = next.findIndex(h => String(h.warehouseId) === hubTransferForm.destId && Number(h.productId) === Number(prod.id));
       if (dIdx > -1) next[dIdx].quantity += qty;
       else next.push({ id: 'temp', warehouseId: hubTransferForm.destId, productId: prod.id, sku: prod.sku, quantity: qty });
       return next;
    });

    try {
       await Promise.all([
          fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: hubTransferForm.sourceId, productId: prod.id, sku: prod.sku, quantity: -qty }) }),
          fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: hubTransferForm.destId, productId: prod.id, sku: prod.sku, quantity: qty }) }),
          fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: 'TRANSFER', quantity: qty, previousStock: currentSourceStock, newStock: currentSourceStock - qty, reference: 'Inter-Hub Transfer', remarks: `From WH-${hubTransferForm.sourceId.padStart(3,'0')} to WH-${hubTransferForm.destId.padStart(3,'0')}`, user: loginUsername, company: selectedCompany, warehouseId: hubTransferForm.destId }) })
       ]);
       showToast("Transfer successful.", "success");
       setHubTransferForm({ sourceId: '', destId: '', productId: '', quantity: '' });
       setHubTransferSearch('');
       setActiveWarehouseModal(null);
       fetchAllData();
    } catch (e) { showToast("Transfer failed.", "error"); fetchAllData(); } finally { setIsProcessing(false); }
  };

  const handleExportExcel = () => {
    try {
      const priceColumn = selectedPricingTierFilter ? "Tier Price (₱)" : "General Price (₱)";
      const exportData = products.map(p => ({
        "SKU": p.sku, "Product Name": p.name, "Category": p.category,
        "Cost Price (₱)": p.purchasePrice, [priceColumn]: catalogPrice(p),
        "Master Stock": p.currentStock, "Unit": p.unit, "Reorder Level": p.reorderLevel,
        "Barcode": p.barcode || 'N/A', "Status": p.isActive ? "Active" : "Inactive"
      }));
      const ws = XLSX.utils.json_to_sheet(exportData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Master Catalog");
      XLSX.writeFile(wb, `${selectedCompany}_Master_${new Date().toISOString().split('T')[0]}.xlsx`);
      showToast("Excel exported successfully.", "success");
    } catch (error) { showToast("Failed to export Excel file.", "error"); }
  };

  // --- BULK EXCEL IMPORT LOGIC ---
  const handleImportExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    
    if (!window.confirm("Import catalog? Existing SKUs will have their names, cost prices, and stock updated. New SKUs will be created.")) {
       if (fileInputRef.current) fileInputRef.current.value = '';
       return;
    }

    setIsProcessing(true);
    const reader = new FileReader();
    
    reader.onload = async (evt) => {
      try {
        const bstr = evt.target?.result;
        const wb = XLSX.read(bstr, { type: 'binary' });
        const wsname = wb.SheetNames[0];
        const data: any[] = XLSX.utils.sheet_to_json(wb.Sheets[wsname]);

        let successCount = 0;
        let errorCount = 0;

        const importPromises = data.map(async (row) => {
          // Smart column header matching (works with your exported file or a fresh template)
          const sku = String(row['SKU'] || row['sku'] || '').trim();
          const name = String(row['Product Name'] || row['Name'] || row['name'] || '').trim();
          const qty = parseInt(row['Master Stock'] || row['Qty'] || row['Quantity'] || row['qty'] || 0, 10) || 0;
          const costPrice = parseFloat(row['Cost Price (₱)'] || row['Cost Price'] || row['Cost'] || 0) || 0;

          if (!sku || !name) return; // Skip empty rows

          const existingProd = products.find(p => p.sku.toUpperCase() === sku.toUpperCase());

          try {
              if (existingProd) {
                  // UPDATE EXISTING PRODUCT
                  await fetch(`${API_BASE_URL}/products/${existingProd.id}`, {
                      method: 'PATCH',
                      headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
                      body: JSON.stringify({ name, purchasePrice: costPrice, currentStock: qty })
                  });
              } else {
                  // CREATE NEW PRODUCT
                  const payload = {
                    sku, name, purchasePrice: costPrice, company: selectedCompany,
                    category: 'General', sellingPrice: 0, minQuantity: 10, reorderLevel: 20, 
                    unit: 'pcs', vatSetting: 'NONE', barcode: sku.toUpperCase(),
                    initialQuantity: qty, username: loginUsername
                  };
                  await fetch(`${API_BASE_URL}/products`, {
                      method: 'POST',
                      headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' },
                      body: JSON.stringify(payload)
                  });
              }
              successCount++;
          } catch (err) {
              errorCount++;
          }
        });

        await Promise.all(importPromises);
        showToast(`Import complete. Success: ${successCount}. Errors: ${errorCount}.`, successCount > 0 ? 'success' : 'error');
        fetchAllData();
      } catch (error) {
        showToast("Error processing Excel file.", "error");
      } finally {
        setIsProcessing(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    };
    reader.readAsBinaryString(file);
  };

  // --- DOWNLOAD BLANK TEMPLATE LOGIC ---
  const handleDownloadTemplate = () => {
    try {
      // Creates a clean template with exactly one example row
      const templateData = [{
        "SKU": "EXAMPLE-001", 
        "Product Name": "Sample Surgical Tool", 
        "Master Stock": 50, 
        "Cost Price (₱)": 1250.00
      }];
      const ws = XLSX.utils.json_to_sheet(templateData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Import_Template");
      XLSX.writeFile(wb, `Product_Import_Template.xlsx`);
      showToast("Template downloaded successfully.", "success");
    } catch (error) { 
      showToast("Failed to download template.", "error"); 
    }
  };

  const filteredProducts = products.filter(p => {
    const matchesSearch = p.name.toLowerCase().includes(searchQuery.toLowerCase()) || p.sku.toLowerCase().includes(searchQuery.toLowerCase());
    const category = categoryFor(p);
    const matchesCategory = selectedCategoryFilter === 'ALL' ||
      (category ? category.id === selectedCategoryFilter || category.ancestorIds.includes(selectedCategoryFilter)
        : legacyCategoryKey(p.category) === selectedCategoryFilter);
    return matchesSearch && matchesCategory;
  });

  // --- NEW: SLICE FOR PAGINATION ---
  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / itemsPerPage));
  const paginatedProducts = filteredProducts.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  const filteredProductsForDropdown = products.filter(p => p.name.toLowerCase().includes(productSearchTerm.toLowerCase()) || p.sku.toLowerCase().includes(productSearchTerm.toLowerCase()));
  const filteredProductsForHubDropdown = products.filter(p => p.name.toLowerCase().includes(hubTransferSearch.toLowerCase()) || p.sku.toLowerCase().includes(hubTransferSearch.toLowerCase()));

  const filteredMovements = movements.filter(m => {
    let keep = true;
    if (ledgerFilterType !== 'ALL' && m.type !== ledgerFilterType) keep = false;
    if (ledgerStartDate && new Date(m.date) < new Date(ledgerStartDate + 'T00:00:00')) keep = false;
    if (ledgerEndDate && new Date(m.date) > new Date(ledgerEndDate + 'T23:59:59')) keep = false;
    return keep;
  });

  const displayedWarehouses = warehouses.filter(w => {
    if (!warehouseSearchQuery) return true;
    const q = warehouseSearchQuery.toLowerCase();
    if (w.name.toLowerCase().includes(q) || w.address.toLowerCase().includes(q)) return true;
    const wStocks = hubStock.filter(h => String(h.warehouseId) === String(w.id) && h.quantity > 0);
    return wStocks.some(stk => {
       const p = products.find(prod => Number(prod.id) === Number(stk.productId) || String(prod.sku) === String(stk.sku));
       return p?.name.toLowerCase().includes(q) || stk.sku.toLowerCase().includes(q);
    });
  });

  const renderProductEditor = (posting: ProductPostingFields = {}) => {
    const editedProduct = products.find(({ id }) => id === productModal.editingId);
    const suppliers = supplierOptions?.company === selectedCompany ? supplierOptions : null;
    const vendorId = productForm.preferredSupplierId || '';
    const parentId = Number(productForm.parentProductId) || '';
    const parents = products.filter(({ id, deletedAt }) => id !== productModal.editingId && !deletedAt);
    const quantity = productModal.editingId === null ? productForm.initialQuantity : editedProduct?.currentStock;
    const sites = hubStock.filter(({ productId }) => productId === productModal.editingId);
    const cost = Number(productForm.purchasePrice);
    const price = Number(productForm.sellingPrice);
    const hasPrices = productForm.purchasePrice !== '' && productForm.purchasePrice != null &&
      productForm.sellingPrice !== '' && productForm.sellingPrice != null && Number.isFinite(cost) && Number.isFinite(price);
    const markup = hasPrices && cost > 0 ? itemPercent.format((price - cost) / cost) : '—';
    const margin = hasPrices && price > 0 ? itemPercent.format((price - cost) / price) : '—';
    const customFields = productForm.customFields as ItemCustomField[];
    const update = (field: string, value: unknown) => setProductForm((previous: typeof productForm) => ({ ...previous, [field]: value }));
    const close = () => setProductModal({ isOpen: false, editingId: null });

    return (
      <form onSubmit={handleProductSubmit} className="item-editor-form">
        <div className="item-editor-content">
          <section className="item-editor-card" aria-labelledby="item-information-title">
            <div className="item-editor-card-header">
              <h3 id="item-information-title">Item information</h3>
              <span className="item-editor-type">Inventory part</span>
            </div>
            <div className="item-editor-identity">
              <div className="item-editor-fields">
                <ItemField label="Item name" wide>
                  <input required value={productForm.name} onChange={(e) => update('name', e.target.value)} />
                </ItemField>
                <ItemField label="Item number / SKU">
                  <input required value={productForm.sku} onChange={(e) => update('sku', e.target.value)} />
                </ItemField>
                <ItemField label="Manufacturer’s part number">
                  <input maxLength={100} value={productForm.manufacturerPartNumber ?? ''} onChange={(e) => update('manufacturerPartNumber', e.target.value)} />
                </ItemField>
                <ItemField label="Parent item">
                  <select value={parentId} onChange={(e) => update('parentProductId', e.target.value)}>
                    <option value="">No parent item</option>
                    {!!parentId && !parents.some(({ id }) => id === parentId) && <option value={parentId}>Saved parent item</option>}
                    {parents.map(({ id, sku, name }) => <option key={id} value={id}>{sku} · {name}</option>)}
                  </select>
                </ItemField>
                <ItemField label="CMDN number">
                  <input value={productForm.cmdn ?? ''} onChange={(e) => update('cmdn', e.target.value.toUpperCase())} />
                </ItemField>
                <ProductCategoryField
                  categories={categories}
                  legacyNames={legacyCategories}
                  value={productForm.category ?? ''}
                  categoryId={productForm.productCategoryId}
                  onChange={(category, productCategoryId) => setProductForm((previous: typeof productForm) => ({
                    ...previous, category, productCategoryId: workspaceCategories ? productCategoryId : undefined,
                  }))}
                />
                <ItemField label="Unit of measure">
                  <input value={productForm.unit ?? ''} onChange={(e) => update('unit', e.target.value)} />
                </ItemField>
                <ItemField label="Barcode">
                  <input value={productForm.barcode ?? ''} onChange={(e) => update('barcode', e.target.value)} />
                </ItemField>
              </div>
              <div className="item-editor-image">
                {productForm.imageUrl || productForm.previousImageUrl ? (
                  <>
                    <img src={productForm.imageUrl || productForm.previousImageUrl} alt="Product preview" />
                    <button type="button" className="item-editor-secondary" onClick={() => {
                      if (productForm.previousImageUrl) {
                        deletedImageVault[productForm.sku] = productForm.previousImageUrl;
                        delete globalImageVault[productForm.sku];
                      }
                      setProductForm((previous: typeof productForm) => ({ ...previous, imageUrl: null, previousImageUrl: '' }));
                    }}>Remove image</button>
                  </>
                ) : (
                  <>
                    <span className="item-editor-empty-image">No image</span>
                    {deletedImageVault[productForm.sku] && <button type="button" className="item-editor-secondary" onClick={() => {
                      update('previousImageUrl', deletedImageVault[productForm.sku]);
                      globalImageVault[productForm.sku] = deletedImageVault[productForm.sku];
                    }}>Restore image</button>}
                  </>
                )}
                <ItemField label="Product image"><input type="file" accept="image/*" onChange={handleModalImageUpload} /></ItemField>
                <label className="item-editor-checkbox"><input type="checkbox" checked={productForm.isActive === false} onChange={(e) => update('isActive', !e.target.checked)} /> Item is inactive</label>
              </div>
            </div>
          </section>

          <div className="item-editor-purchase-sales">
            <section className="item-editor-card" aria-labelledby="item-purchase-title">
              <h3 id="item-purchase-title">Purchase information</h3>
              <ItemField label="Purchase description">
                <textarea rows={3} maxLength={2000} spellCheck value={productForm.purchaseDescription ?? ''} onChange={(e) => update('purchaseDescription', e.target.value)} />
              </ItemField>
              <div className="item-editor-fields">
                <ItemField label="Cost price (₱)">
                  <input type="number" step="0.01" value={productForm.purchasePrice ?? ''} onChange={(e) => update('purchasePrice', e.target.value)} />
                </ItemField>
                <ItemField label="Preferred vendor">
                  <select value={vendorId} disabled={!suppliers || suppliers.error} onChange={(e) => update('preferredSupplierId', e.target.value)}>
                    <option value="">{!suppliers ? 'Loading suppliers…' : suppliers.error ? 'Supplier list unavailable' : 'No preferred vendor'}</option>
                    {!!vendorId && !suppliers?.rows.some(({ id }) => id === vendorId) && <option value={vendorId}>Saved preferred vendor</option>}
                    {suppliers?.rows.map(({ id, legalName, tradeName }) => <option key={id} value={id}>{tradeName && tradeName !== legalName ? `${tradeName} · ${legalName}` : legalName}</option>)}
                  </select>
                </ItemField>
              </div>
              {posting.cogsAccount ?? (canViewPostingAccounts && productModal.editingId === null && (
                <ItemField label="Cost of goods sold account">
                  <select disabled defaultValue="default"><option value="default">Company default</option></select>
                </ItemField>
              ))}
            </section>
            <section className="item-editor-card" aria-labelledby="item-sales-title">
              <h3 id="item-sales-title">Sales information</h3>
              <ItemField label="Sales description">
                <textarea rows={3} maxLength={2000} spellCheck value={productForm.salesDescription ?? ''} onChange={(e) => update('salesDescription', e.target.value)} />
              </ItemField>
              <div className="item-editor-fields">
                <ItemField label="Sales price (₱)">
                  <input type="number" step="0.01" value={productForm.sellingPrice ?? ''} onChange={(e) => update('sellingPrice', e.target.value)} />
                </ItemField>
                <ItemField label="VAT setting">
                  <select value={productForm.vatSetting || 'NONE'} onChange={(e) => update('vatSetting', e.target.value)}>
                    <option value="Vatable">Vatable</option>
                    <option value="NONE">None</option>
                    {!!productForm.vatSetting && !['NONE', 'Vatable'].includes(productForm.vatSetting) && <option value={productForm.vatSetting}>{productForm.vatSetting}</option>}
                  </select>
                </ItemField>
              </div>
              <dl className="item-editor-metrics">
                <div><dt>Markup</dt><dd>{markup}</dd></div>
                <div><dt>Margin</dt><dd>{margin}</dd></div>
              </dl>
              {posting.salesAccount}
              {customerCategories.length > 0 && (
                <details className="item-editor-disclosure">
                  <summary>Customer category pricing overrides</summary>
                  <div className="item-editor-fields">
                    {customerCategories.map(({ id, name }) => (
                      <ItemField key={id} label={`${name} tier price (₱)`}>
                        <input type="number" step="0.01" value={productForm.categoryPrices?.[name] ?? ''} onChange={(e) => update('categoryPrices', { ...productForm.categoryPrices, [name]: e.target.value })} />
                      </ItemField>
                    ))}
                  </div>
                </details>
              )}
            </section>
          </div>

          <section className="item-editor-card" aria-labelledby="item-inventory-title">
            <h3 id="item-inventory-title">Inventory information</h3>
            <div className="item-editor-inventory">
              <dl className="item-editor-stock">
                <dt>Qty on hand</dt>
                <dd>{quantity == null ? '—' : `${quantity.toLocaleString('en-PH')} ${editedProduct?.unit || productForm.unit || 'pcs'}`}</dd>
                <dd className="item-editor-stock-source">Master Quantity</dd>
              </dl>
              <ItemField label="Reorder point">
                <input type="number" min={0} step={1} value={productForm.reorderLevel ?? ''} onChange={(e) => update('reorderLevel', e.target.value)} />
              </ItemField>
              <ItemField label="Minimum quantity">
                <input type="number" min={0} step={1} value={productForm.minQuantity ?? ''} onChange={(e) => update('minQuantity', e.target.value)} />
              </ItemField>
              {posting.inventoryAccount}
            </div>
            {editedProduct && (
              <div className="item-editor-stock-details">
                <details className="item-editor-disclosure">
                  <summary>Inventory site info</summary>
                  <dl className="item-editor-site-list">
                    <div><dt>Master / Office</dt><dd>{editedProduct.currentStock.toLocaleString('en-PH')} {editedProduct.unit}</dd></div>
                    {warehouseStockAvailableFor === selectedCompany && sites.map((site) => (
                      <div key={site.id}>
                        <dt>{warehouses.find(({ id }) => String(id) === String(site.warehouseId))?.name ?? `Warehouse ${site.warehouseId}`}</dt>
                        <dd>{site.quantity.toLocaleString('en-PH')} {editedProduct.unit}</dd>
                      </div>
                    ))}
                  </dl>
                  {warehouseStockAvailableFor !== selectedCompany ? <p>Warehouse quantities unavailable.</p> : sites.length === 0 && <p>No warehouse stock records for this item.</p>}
                </details>
                {canFinance && (
                  <div className="item-editor-cost">
                    <span>Approved landed cost</span>
                    <strong>{editedProduct.landedCostReference == null ? '—' : money(editedProduct.landedCostReference, 6)}</strong>
                    <button type="button" className="item-editor-secondary" onClick={() => setCostHistoryProduct(editedProduct)}>View cost history</button>
                  </div>
                )}
              </div>
            )}
            {productModal.editingId === null && (
              <details className="item-editor-disclosure">
                <summary>Initial Master / Office receipt</summary>
                <div className="item-editor-fields item-editor-three-fields">
                  <ItemField label="Starting quantity"><input type="number" min={0} step={1} value={productForm.initialQuantity} onChange={(e) => update('initialQuantity', parseInt(e.target.value) || 0)} /></ItemField>
                  <ItemField label="Batch number"><input value={productForm.batchNumber} onChange={(e) => update('batchNumber', e.target.value)} /></ItemField>
                  <ItemField label="Expiration date"><input type="date" value={productForm.expirationDate} onChange={(e) => update('expirationDate', e.target.value)} /></ItemField>
                </div>
              </details>
            )}
            {canFinance && (editedProduct ? (
              <ProductAverageCost key={`${selectedCompany}:${editedProduct.id}`} api={API_BASE_URL} company={selectedCompany} productId={editedProduct.id} />
            ) : (
              <dl className="item-editor-cost">
                <dt>Average cost</dt>
                <dd>Available after posting a supplier bill linked to this item’s warehouse receipt.</dd>
              </dl>
            ))}
          </section>

          <section className="item-editor-card" aria-labelledby="item-additional-title">
            <h3 id="item-additional-title">Additional details</h3>
            <details className="item-editor-disclosure">
              <summary>Item notes and custom fields</summary>
              <ItemField label="Item notes"><textarea rows={3} maxLength={4000} spellCheck value={productForm.itemNotes ?? ''} onChange={(e) => update('itemNotes', e.target.value)} /></ItemField>
              {customFields.map(({ name, value }, index) => (
                <div className="item-editor-custom-field" key={index}>
                  <ItemField label={`Field ${index + 1} name`}><input maxLength={60} value={name} onChange={(e) => update('customFields', customFields.map((field, position) => position === index ? { ...field, name: e.target.value } : field))} /></ItemField>
                  <ItemField label={`Field ${index + 1} value`}><input maxLength={500} value={value} onChange={(e) => update('customFields', customFields.map((field, position) => position === index ? { ...field, value: e.target.value } : field))} /></ItemField>
                  <button type="button" className="item-editor-secondary" aria-label={`Remove custom field ${index + 1}`} onClick={() => update('customFields', customFields.filter((_, position) => position !== index))}>Remove</button>
                </div>
              ))}
              <button type="button" className="item-editor-secondary" disabled={customFields.length >= 12} onClick={() => update('customFields', [...customFields, { name: '', value: '' }])}>Add custom field</button>
            </details>
          </section>
        </div>
        <footer className="item-editor-footer">
          <div>{posting.status}</div>
          <div className="item-editor-actions">
            <button type="button" className="item-editor-secondary" disabled={isProcessing} onClick={close}>Cancel</button>
            {posting.save}
            <button type="submit" className="item-editor-primary" disabled={isProcessing}>{isProcessing ? 'Saving…' : 'Save item'}</button>
            {productModal.editingId === null && canViewPostingAccounts && canEditPostingAccounts && (
              <button type="submit" name="choosePostingAccounts" className="item-editor-secondary" disabled={isProcessing}>Save and choose posting accounts</button>
            )}
          </div>
        </footer>
      </form>
    );
  };

  return (
    <div className="directory-workspace catalog-workspace flex h-screen w-full bg-[#F8FAFC] font-sans text-slate-900 overflow-hidden">
      {canFinance && costHistoryProduct && <ProductCostHistory api={API_BASE_URL} company={selectedCompany} product={costHistoryProduct} onClose={() => setCostHistoryProduct(null)} />}
      
      {toast && (
        <div role={toast.type === 'error' ? 'alert' : 'status'} className={`fixed bottom-6 right-6 z-[220] px-5 py-3.5 rounded-xl shadow-xl font-bold text-sm transition-all ${toast.type === 'success' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-rose-50 text-rose-800 border border-rose-200'}`}>
          {toast.message}
        </div>
      )}

      {previewImage && (
        <div className="fixed inset-0 bg-slate-900/90 backdrop-blur-sm z-[200] flex items-center justify-center p-8" onClick={() => setPreviewImage(null)}>
          <img src={previewImage} alt="Preview" className="max-w-full max-h-[90vh] object-contain rounded-2xl shadow-2xl" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      {/* SIDEBAR NAVIGATION */}
      <aside aria-label="Inventory views" className="directory-tabs fixed inset-y-0 left-0 z-50 bg-[#0F172A] text-slate-300 w-64 md:relative flex flex-col shadow-xl">
        <div className="directory-tabs-brand h-20 flex items-center px-6 border-b border-slate-800 bg-[#0B1120]">
          <h1 className="text-xl font-black text-white uppercase tracking-wider truncate">{selectedCompany}</h1>
        </div>
        <div className="directory-tab-links flex-1 p-4 space-y-2 overflow-y-auto">
          <div className="directory-tabs-label text-[10px] font-black text-slate-500 uppercase tracking-widest mb-2 mt-4 ml-2">Core Modules</div>
          {[
            { id: 'products', label: 'Master Catalog' },
            { id: 'movements', label: 'Stock Ledger' },
            { id: 'warehouses', label: 'Warehouses' },
            { id: 'receiving', label: 'Receiving', badge: pendingReceivables.length }
          ].map(view => (
            <button key={view.id} onClick={() => { setActiveView(view.id as any); setIsMobileMenuOpen(false); }} className={`w-full text-left px-4 py-3 text-sm font-bold uppercase tracking-wider transition-all rounded-xl flex justify-between items-center ${activeView === view.id ? 'bg-white text-slate-900 shadow-sm' : 'bg-transparent text-slate-400 hover:bg-slate-800 hover:text-white'}`}>
              {view.label}
              {view.badge !== undefined && view.badge > 0 && (
                <span className="animate-pulse bg-rose-500 text-white px-2 py-0.5 rounded-full text-[10px] font-black">{view.badge}</span>
              )}
            </button>
          ))}
        </div>
      </aside>

      {/* MAIN CONTENT AREA */}
      <div className="directory-body flex-1 flex flex-col min-w-0">
        
        {/* RESPONSIVE HEADER */}
        <header className="directory-heading h-20 bg-white border-b border-slate-200 flex items-center justify-between px-4 sm:px-6 shrink-0 shadow-sm z-10 gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <button onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)} className="catalog-menu-toggle md:hidden font-black text-slate-900 px-3 py-2 bg-slate-100 rounded-lg text-xs shrink-0">MENU</button>
            <div className="directory-title truncate hidden sm:block">
              <h2 className="text-xl sm:text-2xl font-black text-slate-900 uppercase tracking-tighter truncate">
                {activeView === 'products' ? 'Product Catalog' : activeView === 'movements' ? 'Historical Ledger' : activeView === 'warehouses' ? 'Warehouses' : 'Physical Receiving'}
              </h2>
            </div>
          </div>
          <div className="directory-heading-actions flex gap-2 shrink-0">
            <button onClick={onBack} className="px-4 py-2 bg-white border border-slate-300 text-slate-700 font-bold uppercase text-[10px] sm:text-xs rounded-xl hover:bg-slate-50 transition-colors shadow-sm">Gateway</button>
            <button onClick={onLogout} className="px-4 py-2 bg-rose-500 text-white font-bold uppercase text-[10px] sm:text-xs rounded-xl hover:bg-rose-600 transition-colors shadow-sm">Logout</button>
          </div>
        </header>

       {/* LOCKED MAIN CONTAINER PREVENTS EXTERNAL SCROLLING */}
        <main className="directory-main flex-1 flex flex-col bg-[#F8FAFC] overflow-hidden min-h-0">
          
        {/* VIEW: PRODUCTS */}
          {activeView === 'products' && (
            <div className="catalog-products flex flex-col flex-1 h-full w-full max-w-[1600px] mx-auto animate-in fade-in duration-300 p-4 sm:p-6 gap-4 min-h-0">
              
              <div className="catalog-toolbar flex flex-col lg:flex-row justify-between gap-4 bg-white p-4 rounded-2xl border border-slate-200 shadow-sm shrink-0">
                <div className="catalog-filters flex flex-1 flex-col xl:flex-row gap-3">
                  {/* CATEGORY FILTER DROPDOWN */}
                  <select 
                    aria-label="Product category"
                    value={selectedCategoryFilter} 
                    onChange={(e) => setSelectedCategoryFilter(e.target.value)} 
                    className="px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold uppercase outline-none focus:ring-2 focus:ring-blue-500 shadow-sm cursor-pointer text-slate-700 w-full xl:w-48 appearance-none"
                  >
                    <option value="ALL">All Prod Categories</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>{category.path}</option>
                    ))}
                    {legacyCategories.map((name) => (
                      <option key={name} value={legacyCategoryKey(name)}>{name}</option>
                    ))}
                  </select>

                  {/* CUSTOMER PRICING TIER FILTER DROPDOWN */}
                  <select 
                    aria-label="Customer pricing tier"
                    value={selectedPricingTierFilter} 
                    onChange={(e) => setSelectedPricingTierFilter(e.target.value)} 
                    className="px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold uppercase outline-none focus:ring-2 focus:ring-amber-500 shadow-sm cursor-pointer text-slate-700 w-full xl:w-48 appearance-none"
                  >
                    <option value="">General price</option>
                    {customerCategories.map(cat => (
                      <option key={cat.id} value={cat.name}>Tier: {cat.name}</option>
                    ))}
                  </select>

                  <select 
                    aria-label="Warehouse hub"
                    value={selectedHubFilter} 
                    onChange={(e) => setSelectedHubFilter(e.target.value)} 
                    className="px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold uppercase outline-none focus:ring-2 focus:ring-blue-500 shadow-sm cursor-pointer text-slate-700 w-full xl:w-48 appearance-none"
                  >
                    <option value="ALL">All Hubs (Combined)</option>
                    {warehouses.map(w => <option key={w.id} value={String(w.id)}>{w.name}</option>)}
                  </select>
                </div>
                
                <div className="catalog-actions flex flex-wrap gap-2 shrink-0">
                  {isAuthorizedAdmin && (
                    <button type="button" className="item-editor-secondary" onClick={() => {
                      if (workspaceCategories) setManageCategories(true);
                      else {
                        showToast('Categories are still loading. Try again shortly.', 'error');
                        void fetchAllData();
                      }
                    }}>Manage categories</button>
                  )}
                  {isAuthorizedAdmin && customerCategories.length > 0 && (
                    <button onClick={() => setBulkPricingModal({ isOpen: true, tier: customerCategories[0]?.name || '', percentage: '' })} className="w-full sm:w-auto px-5 py-2.5 bg-amber-50 border border-amber-200 text-amber-700 font-bold uppercase text-[10px] rounded-xl shadow-sm hover:bg-amber-100 transition-colors">Bulk Pricing</button>
                  )}
{isAuthorizedAdmin && (
                    <>
                      <button onClick={handleDownloadTemplate} className="w-full sm:w-auto px-5 py-2.5 bg-slate-100 border border-slate-200 text-slate-700 font-bold uppercase text-[10px] rounded-xl shadow-sm hover:bg-slate-200 transition-colors">
                        Get Template
                      </button>

                      <input type="file" accept=".xlsx, .xls, .csv" className="hidden" ref={fileInputRef} onChange={handleImportExcel} />
                      
                      <button onClick={() => fileInputRef.current?.click()} disabled={isProcessing} className="w-full sm:w-auto px-5 py-2.5 bg-emerald-50 border border-emerald-200 text-emerald-700 font-bold uppercase text-[10px] rounded-xl shadow-sm hover:bg-emerald-100 transition-colors disabled:opacity-50">
                        {isProcessing ? 'Importing...' : 'Import Excel'}
                      </button>
                      
                      <button onClick={handleExportExcel} className="w-full sm:w-auto px-5 py-2.5 bg-white border border-slate-200 text-slate-700 font-bold uppercase text-[10px] rounded-xl shadow-sm hover:bg-slate-50 transition-colors">
                        Export Excel
                      </button>
                    </>
                  )}
                  <button onClick={() => { setProductForm(initialProductForm); setProductModal({ isOpen: true, editingId: null }); }} className="w-full sm:w-auto px-5 py-2.5 bg-blue-600 text-white font-bold uppercase text-[10px] rounded-xl shadow-sm hover:bg-blue-700 transition-colors">+ Register Item</button>
                </div>
              </div>

              {selectedProductIds.length > 0 && (
                <div className="bg-blue-50 border border-blue-200 p-3 rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm animate-in slide-in-from-top-2 shrink-0">
                  <div className="font-black text-blue-900 uppercase text-xs tracking-widest px-2">{selectedProductIds.length} ITEMS SELECTED</div>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => openBulkTx('RECEIVE')} className="px-4 py-2 bg-emerald-500 text-white font-bold uppercase text-[10px] rounded-lg shadow-sm hover:bg-emerald-600 transition-colors">Receive</button>
                    <button onClick={() => openBulkTx('RETURN')} className="px-4 py-2 bg-sky-500 text-white font-bold uppercase text-[10px] rounded-lg shadow-sm hover:bg-sky-600 transition-colors">Return to Hub</button>
                    <button onClick={() => openBulkTx('ISSUE')} className="px-4 py-2 bg-amber-500 text-white font-bold uppercase text-[10px] rounded-lg shadow-sm hover:bg-amber-600 transition-colors">Issue</button>
                    <button onClick={() => openBulkTx('ADJUST')} className="px-4 py-2 bg-indigo-500 text-white font-bold uppercase text-[10px] rounded-lg shadow-sm hover:bg-indigo-600 transition-colors">Adjust Master</button>
                    {isAuthorizedAdmin && (
                      <button onClick={() => handleDeleteProducts(selectedProductIds)} className="px-4 py-2 bg-rose-500 text-white font-bold uppercase text-[10px] rounded-lg shadow-sm hover:bg-rose-600 transition-colors ml-2 border border-rose-600">Delete</button>
                    )}
                  </div>
                </div>
              )}

              {/* STICKY SCROLLING TABLE CONTAINER */}
              <div className="directory-table-card flex-1 bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden flex flex-col min-h-0">
                <div className="directory-table-scroll flex-1 overflow-auto w-full relative" tabIndex={0} role="region" aria-label="Product catalog table">
                  <table className="catalog-table w-full text-left text-xs border-collapse table-fixed min-w-[1200px]">
                    <thead className="bg-slate-50 sticky top-0 z-20 shadow-sm border-b border-slate-200">
                      <tr>
                        <th className="py-3 px-4 w-12 text-center border-b border-slate-200 align-middle">
                          <input type="checkbox" checked={selectedProductIds.length === filteredProducts.length && filteredProducts.length > 0} onChange={() => toggleSelectAll(filteredProducts)} className="w-3.5 h-3.5 rounded border-slate-300 cursor-pointer" />
                        </th>
                        <th className="py-2 px-4 w-[30%] border-b border-slate-200 align-middle">
                          <div className="relative">
                            <svg className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
                            <input 
                              type="text" 
                              aria-label="Search products by SKU or name"
                              placeholder="SEARCH SKU OR NAME..." 
                              value={searchQuery} 
                              onChange={(e) => setSearchQuery(e.target.value)} 
                              className="w-full pl-9 pr-3 py-2 bg-white border border-slate-200 rounded-lg text-xs font-bold uppercase outline-none focus:ring-2 focus:ring-blue-500 transition-shadow shadow-sm" 
                            />
                          </div>
                        </th>
                        <th className="py-3 px-4 font-black text-slate-500 uppercase tracking-widest text-[9px] w-[12%] border-b border-slate-200 align-middle">Category</th>
                        <th className="py-3 px-4 font-black text-slate-500 uppercase tracking-widest text-[9px] w-[15%] border-b border-slate-200 align-middle">
                          {selectedPricingTierFilter ? `Tier: ${selectedPricingTierFilter}` : 'General price'}
                        </th>
                        <th className="py-3 px-4 font-black text-slate-500 uppercase tracking-widest text-[9px] text-center w-[10%] border-b border-slate-200 align-middle">Master Stock</th>
                        <th className="py-3 px-4 font-black text-slate-500 uppercase tracking-widest text-[9px] text-center w-[10%] border-b border-slate-200 align-middle">
                          {selectedHubFilter === 'ALL' ? 'Hub Stock (All)' : `Hub Stock`}
                        </th>
                        <th className="py-3 px-4 font-black text-slate-500 uppercase tracking-widest text-[9px] text-center w-[20%] border-b border-slate-200 align-middle">Settings</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {filteredProducts.length === 0 ? (
                        <tr><td colSpan={7} className="py-12 text-center text-slate-400 font-medium">No items found matching your filters.</td></tr>
                      ) : (
                        paginatedProducts.map(p => {
                          const displayPrice = catalogPrice(p);
                            
                          return (
                            <tr key={p.id} className={`hover:bg-slate-50 transition-colors group ${selectedProductIds.includes(p.id) ? 'bg-blue-50/20' : ''}`}>
                              <td className="py-2.5 px-4 text-center align-middle">
                                <input type="checkbox" checked={selectedProductIds.includes(p.id)} onChange={() => toggleSelection(p.id)} className="w-3.5 h-3.5 rounded border-slate-300 cursor-pointer" />
                              </td>
                          <td className="py-2.5 px-4 align-middle">
                                <div className="flex items-center gap-3">
                                  {p.imageUrl && typeof p.imageUrl === 'string' && p.imageUrl.length > 0 ? (
                                    <img src={p.imageUrl} alt={p.name} className="w-10 h-10 rounded-lg object-cover border border-slate-200 cursor-pointer shadow-sm shrink-0" onClick={() => setPreviewImage(p.imageUrl || '')} />
                                  ) : (
                                    <div className="w-10 h-10 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-center text-[8px] font-bold uppercase text-center text-slate-300 cursor-pointer shrink-0" onClick={() => { if(globalImageVault[p.sku]) setPreviewImage(globalImageVault[p.sku]); }}>No Img</div>
                                  )}
                             <div className="min-w-0 flex flex-col items-start w-full">
                                    <div className="font-bold text-xs text-slate-900 uppercase leading-tight whitespace-normal break-words max-w-[300px] xl:max-w-full">{p.name}</div>
                                    <div className="mt-1 font-mono text-xs font-black text-indigo-700 bg-indigo-50 px-2.5 py-1 rounded-md border border-indigo-100 truncate shadow-sm inline-block">{p.sku}</div>
                                    {p.cmdn && (
                                      <div className="mt-1 font-mono text-[10px] font-black text-fuchsia-700 bg-fuchsia-50 px-2 py-0.5 rounded border border-fuchsia-200 truncate shadow-sm inline-block tracking-widest">
                                        CMDN: {p.cmdn}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td className="py-2.5 px-4 align-middle text-[10px] font-bold text-slate-600 uppercase truncate">
                                <span className="bg-slate-100 px-2 py-0.5 rounded border border-slate-200" title={categoryFor(p)?.path ?? p.category}>{categoryFor(p)?.path ?? p.category}</span>
                              </td>
                           <td className="py-2.5 px-4 align-middle">
                                <div className="font-mono text-sm font-black text-amber-600 mb-1.5">
                                  ₱{displayPrice.toFixed(2)}
                                </div>
                                <div className="inline-flex items-center gap-1.5 font-mono text-xs font-black text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-200 shadow-sm">
                                  <span className="text-[9px] uppercase tracking-widest text-emerald-600/70">COST</span>
                                  {p.purchasePrice == null ? '—' : `₱${Number(p.purchasePrice).toFixed(2)}`}
                                </div>
                                {canFinance && <button type="button" className="mt-2 block text-left text-[10px] font-semibold text-cyan-700 hover:underline" onClick={() => setCostHistoryProduct(p)}>{p.landedCostReference == null ? 'View landed cost history' : `Landed reference: ₱${Number(p.landedCostReference).toFixed(2)}`}</button>}
                              </td>
                              <td className="py-2.5 px-4 align-middle text-center">
                                <div className={`font-mono text-sm font-black ${p.currentStock <= p.reorderLevel ? 'text-rose-600' : 'text-slate-700'}`}>{p.currentStock} <span className="text-[9px] text-slate-400 font-sans">{p.unit}</span></div>
                              </td>
                              <td className="py-2.5 px-4 align-middle text-center">
                                {(() => {
                                  const filteredHubList = hubStock.filter(h => {
                                    const isMatch = (String(h.productId) === String(p.id) || String(h.sku) === String(p.sku));
                                    if (!isMatch) return false;
                                    if (selectedHubFilter === 'ALL') return warehouses.some(w => String(w.id) === String(h.warehouseId));
                                    return String(h.warehouseId) === String(selectedHubFilter);
                                  });
                                  const displayQty = filteredHubList.reduce((acc, val) => acc + val.quantity, 0);
                                  return <div className="font-mono text-sm font-black text-slate-700">{displayQty} <span className="text-[9px] text-slate-400 font-sans">{p.unit}</span></div>;
                                })()}
                              </td>
                              <td className="py-2.5 px-4 align-middle text-center">
                                <div className="flex items-center justify-center gap-1">
                                  <button onClick={() => openTx([p], 'RECEIVE')} className="p-1.5 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded transition-colors" title="Receive into Master Stock">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M7 11l5-5m0 0l5 5m-5-5v12" /></svg>
                                  </button>
                                  <button onClick={() => openTx([p], 'RETURN')} className="p-1.5 text-slate-400 hover:text-sky-600 hover:bg-sky-50 rounded transition-colors" title="Return to Warehouse Hub">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" /></svg>
                                  </button>
                                  <button onClick={() => openTx([p], 'ISSUE')} className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors" title="Issue to External Client">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M17 13l-5 5m0 0l-5-5m5 5V6" /></svg>
                                  </button>
                                  <button onClick={() => openTx([p], 'ADJUST')} className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded transition-colors" title="Adjust Physical Master Stock">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                                  </button>
                                  <div className="w-px h-4 bg-slate-200 mx-1"></div>
                                  <button onClick={() => { setProductForm({ ...p, previousImageUrl: deletedImageVault[p.sku] || globalImageVault[p.sku] || '', categoryPrices: { ...(p.categoryPrices || {}) }, customFields: Object.entries(p.customFields ?? {}).map(([name, value]) => ({ name, value })) }); setProductModal({ isOpen: true, editingId: p.id }); }} className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition-colors" title="Edit Product Specs">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" /></svg>
                                  </button>
                                  {isAuthorizedAdmin && (
                                    <button onClick={() => handleDeleteProducts([p.id])} className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors ml-0.5" title="Permanently Delete Item">
                                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
              
          {/* COMPACT FOOTER WITH PAGINATION */}
              <div className="directory-pagination p-3 bg-slate-50 flex items-center justify-between text-[10px] font-bold text-slate-500 uppercase tracking-widest shrink-0 rounded-b-2xl -mt-4 border-t border-slate-200">
                <div className="px-2">
                  Showing {(currentPage - 1) * itemsPerPage + 1} to {Math.min(currentPage * itemsPerPage, filteredProducts.length)} of {filteredProducts.length}
                </div>
                <div className="flex gap-2 pr-2">
                  <button 
                    onClick={() => setCurrentPage(p => Math.max(1, p - 1))} 
                    disabled={currentPage === 1}
                    className="px-4 py-1.5 bg-white border border-slate-300 text-slate-700 rounded-md text-xs font-black uppercase tracking-widest disabled:opacity-30 transition-all hover:bg-slate-100"
                  >
                    Prev
                  </button>
                  <button 
                    onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))} 
                    disabled={currentPage === totalPages}
                    className="px-4 py-1.5 bg-white border border-slate-300 text-slate-700 rounded-md text-xs font-black uppercase tracking-widest disabled:opacity-30 transition-all hover:bg-slate-100"
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* VIEW: RECEIVING (NEW P.O. PLACEMENT QUEUE) */}
          {activeView === 'receiving' && (
            <div className="catalog-receiving max-w-7xl mx-auto space-y-6 animate-in fade-in duration-300 p-4 sm:p-6">
              {importReceivingError && <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">{importReceivingError}</p>}
              <div className="bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col flex-1 overflow-hidden relative">
                <div className="p-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center shrink-0">
                  <div>
                    <h3 className="font-bold text-slate-800 uppercase tracking-widest text-sm">Delivery Placement Queue</h3>
                    <p className="text-[10px] font-bold text-slate-400 mt-1 uppercase tracking-widest">Assign delivered P.O. items to physical facilities</p>
                  </div>
                </div>
                <div className="flex-1 overflow-auto w-full">
                  <table className="w-full text-left text-sm whitespace-nowrap min-w-[800px] border-collapse">
                    <thead className="bg-white shadow-sm sticky top-0 z-20">
                      <tr>
                        <th className="py-4 px-6 font-black text-slate-500 uppercase tracking-widest text-[10px] border-b border-slate-200">Ref / P.O. Number</th>
                        <th className="py-4 px-6 font-black text-slate-500 uppercase tracking-widest text-[10px] border-b border-slate-200">Supplier Origin</th>
                        <th className="py-4 px-6 font-black text-slate-500 uppercase tracking-widest text-[10px] text-center border-b border-slate-200">Items to Place</th>
                        <th className="py-4 px-6 font-black text-slate-500 uppercase tracking-widest text-[10px] text-center border-b border-slate-200">Delivery Status</th>
                        <th className="py-4 px-6 font-black text-slate-500 uppercase tracking-widest text-[10px] text-right border-b border-slate-200">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {pendingReceivables.length === 0 ? (
                        <tr><td colSpan={5} className="py-20 text-center text-slate-400 font-medium">No verified deliveries pending placement.</td></tr>
                      ) : (
                        pendingReceivables.map(po => {
                          const itemsToPlace = po.items?.filter((i: any) => i.confirmedQty && i.confirmedQty > 0) || [];
                          return (
                            <tr key={po.id} className="hover:bg-slate-50 transition-colors">
                              <td className="py-4 px-6">
                                <div className="font-mono text-sm font-black text-sky-700">{po.poNumber}</div>
                                <div className="text-[10px] font-bold text-slate-400 mt-0.5">Ref: {po.osReference || 'N/A'}</div>
                              </td>
                              <td className="py-4 px-6 font-bold text-slate-700 uppercase">{po.supplierName || 'Unknown Vendor'}</td>
                              <td className="py-4 px-6 text-center font-black text-slate-700">
                                {itemsToPlace.length} Lines
                              </td>
                              <td className="py-4 px-6 text-center">
                                <span className={`px-2.5 py-1 text-[9px] font-black uppercase tracking-wider rounded-md ${po.status === 'Partially Received' ? 'bg-amber-100 text-amber-700 border border-amber-200' : 'bg-emerald-100 text-emerald-700 border border-emerald-200'}`}>
                                  {po.status}
                                </span>
                              </td>
                              <td className="py-4 px-6 text-right">
                                <button onClick={() => { 
                                    setPlacementPo(po); 
                                    const initDest: Record<string, string> = {};
                                    itemsToPlace.forEach((i: any) => initDest[i.id] = 'MASTER');
                                    setPlacementDestinations(initDest);
                                  }} 
                                  className="px-4 py-2 bg-slate-900 text-white rounded-lg text-[10px] font-black uppercase tracking-wider hover:bg-slate-800 transition-colors shadow-sm"
                                >
                                  Place Stock
                                </button>
                              </td>
                            </tr>
                          )
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

         {/* VIEW: MOVEMENTS (LEDGER) */}
          {activeView === 'movements' && (
            <div className="catalog-ledger flex flex-col flex-1 h-full w-full max-w-[1600px] mx-auto animate-in fade-in duration-300 p-4 sm:p-6 gap-4 min-h-0">
              
              {/* FILTERS CONTAINER */}
              <div className="catalog-ledger-filters flex flex-col sm:flex-row flex-wrap gap-4 items-end bg-white p-4 rounded-2xl border border-slate-200 shadow-sm shrink-0">
                <div className="flex flex-col gap-1 w-full sm:w-auto sm:flex-1">
                  <label className="text-[10px] font-bold uppercase text-slate-500">Transaction Type</label>
                  <select value={ledgerFilterType} onChange={e => setLedgerFilterType(e.target.value)} className="w-full px-4 py-2.5 border border-slate-200 rounded-xl font-bold outline-none text-sm bg-slate-50 focus:ring-2 focus:ring-blue-500 appearance-none cursor-pointer">
                    <option value="ALL">All Transactions</option>
                    <option value="RECEIVE">Receives</option>
                    <option value="ISSUE">Issues</option>
                    <option value="RETURN">Returns</option>
                    <option value="TRANSFER">Transfers</option>
                    <option value="ADJUST">Adjustments</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1 w-full sm:w-auto sm:flex-1">
                  <label className="text-[10px] font-bold uppercase text-slate-500">Start Date</label>
                  <input type="date" value={ledgerStartDate} onChange={e => setLedgerStartDate(e.target.value)} className="w-full px-4 py-2.5 border border-slate-200 rounded-xl font-bold outline-none text-sm bg-slate-50 focus:ring-2 focus:ring-blue-500" />
                </div>
                <div className="flex flex-col gap-1 w-full sm:w-auto sm:flex-1">
                  <label className="text-[10px] font-bold uppercase text-slate-500">End Date</label>
                  <input type="date" value={ledgerEndDate} onChange={e => setLedgerEndDate(e.target.value)} className="w-full px-4 py-2.5 border border-slate-200 rounded-xl font-bold outline-none text-sm bg-slate-50 focus:ring-2 focus:ring-blue-500" />
                </div>
                <div className="flex w-full sm:w-auto sm:ml-auto">
                  <button onClick={() => { setLedgerFilterType('ALL'); setLedgerStartDate(''); setLedgerEndDate(''); }} className="w-full sm:w-auto px-5 py-2.5 border border-slate-200 rounded-xl font-bold uppercase text-xs hover:bg-slate-50 transition-colors h-[42px]">Clear Filters</button>
                </div>
              </div>

              <div className="directory-table-card directory-table-scroll bg-white border border-slate-200 rounded-2xl shadow-sm overflow-x-auto" tabIndex={0} role="region" aria-label="Stock ledger table">
                <table className="w-full text-left border-collapse min-w-[1000px]">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="py-4 px-5 text-xs font-bold uppercase tracking-widest text-slate-500">Timestamp</th>
                      <th className="py-4 px-5 text-xs font-bold uppercase tracking-widest text-slate-500">Item</th>
                      <th className="py-4 px-5 text-xs font-bold uppercase tracking-widest text-slate-500">Type / Qty</th>
                      <th className="py-4 px-5 text-xs font-bold uppercase tracking-widest text-slate-500">Audit Info</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredMovements.map(m => (
                      <tr key={m.id} className="hover:bg-slate-50 transition-colors">
                        <td className="py-4 px-5 text-xs font-medium text-slate-500">{new Date(m.date).toLocaleString()}</td>
                        <td className="py-4 px-5">
                          <div className="font-black text-slate-900 text-sm uppercase">{m.productName}</div>
                          <div className="text-[10px] font-bold text-slate-500 mt-0.5">{m.sku}</div>
                        </td>
                        <td className="py-4 px-5">
                          <span className={`px-2.5 py-1 rounded-md text-[10px] font-black uppercase ${m.type === 'RECEIVE' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : m.type === 'RETURN' ? 'bg-sky-50 text-sky-700 border border-sky-200' : m.type === 'ISSUE' ? 'bg-rose-50 text-rose-700 border border-rose-200' : m.type === 'TRANSFER' ? 'bg-amber-50 text-amber-700 border border-amber-200' : m.type === 'ADJUST' ? 'bg-indigo-50 text-indigo-700 border border-indigo-200' : 'bg-slate-100 text-slate-700 border border-slate-200'}`}>{m.type}</span>
                          <span className="ml-3 font-black text-slate-900">{m.quantity}</span>
                        </td>
                        <td className="py-4 px-5">
                          <div className="text-xs font-bold text-slate-900">{m.warehouse?.name || (m.type === 'TRANSFER' || m.type === 'RETURN' ? 'Transfer / Return Log' : 'Master Placement')}</div>
                          <div className="text-[10px] font-medium text-slate-500 mt-1">Ref: {m.reference || 'N/A'} | User: {m.user} | Bal: {m.previousStock} → {m.newStock}</div>
                          {m.remarks && <div className="text-[10px] font-bold text-sky-700 mt-1 uppercase bg-sky-50 inline-block px-1.5 py-0.5 rounded">{m.remarks}</div>}
                        </td>
                      </tr>
                    ))}
                    {filteredMovements.length === 0 && <tr><td colSpan={4} className="py-12 text-center text-sm font-medium text-slate-400 uppercase">No movements match current filters.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          )}

      {/* VIEW: WAREHOUSES */}
          {activeView === 'warehouses' && (
            <div className="catalog-warehouses flex flex-col h-full w-full max-w-[1600px] mx-auto animate-in fade-in duration-300 space-y-4 p-4 sm:p-6 min-h-0">
              <div className="catalog-warehouse-toolbar flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-white p-4 rounded-2xl border border-slate-200 shadow-sm shrink-0">
                 
                 {/* SEARCH BAR MOVED HERE */}
                 <div className="relative w-full sm:w-80 shrink-0">
                   <svg className="w-5 h-5 absolute left-3 top-2.5 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
                   <input type="text" placeholder="SEARCH HUBS OR ITEMS..." value={warehouseSearchQuery} onChange={(e) => setWarehouseSearchQuery(e.target.value)} className="w-full pl-10 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold uppercase outline-none focus:ring-2 focus:ring-blue-500 transition-shadow shadow-sm" />
                 </div>
                 
                 {/* Compact Action Buttons */}
                 <div className="flex flex-wrap gap-2 w-full sm:w-auto">
                   {isAuthorizedAdmin && ( <button onClick={() => { setEditingWarehouseId(null); setWarehouseForm({name: '', address: '', status: 'Active'}); setActiveWarehouseModal('REGISTER'); }} className="px-4 py-2 bg-blue-600 text-white rounded-lg font-bold uppercase text-[10px] shadow-sm hover:bg-blue-700 transition-colors">+ Register</button> )}
                   <button onClick={() => setActiveWarehouseModal('ADJUST')} className="px-4 py-2 bg-indigo-600 text-white rounded-lg font-bold uppercase text-[10px] shadow-sm hover:bg-indigo-700 transition-colors">Adjust Stock</button>
                   <button onClick={() => setActiveWarehouseModal('TRANSFER')} className="px-4 py-2 bg-amber-500 text-white rounded-lg font-bold uppercase text-[10px] shadow-sm hover:bg-amber-600 transition-colors">Transfer</button>
                 </div>
              </div>
              {/* GRID ACCORDION LAYOUT */}
              <div className="flex-1 overflow-y-auto min-h-0 pt-4 pb-12">
                 {displayedWarehouses.length === 0 ? (
                    <div className="text-center text-slate-400 font-bold py-12">No facilities found.</div>
                 ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 items-start">
                      {displayedWarehouses.map(w => {
                        const whStocks = hubStock.filter(h => String(h.warehouseId) === String(w.id) && h.quantity > 0);
                     const filteredWhStocks = whStocks.filter(stk => {
  const p = products.find(prod => Number(prod.id) === Number(stk.productId) || String(prod.sku) === String(stk.sku));
  
  // 1. Filter by the local accordion search box
  const localQ = (localAccordionSearch[w.id] || '').toLowerCase();
  if (localQ && !(p?.name.toLowerCase().includes(localQ) || stk.sku.toLowerCase().includes(localQ))) {
     return false;
  }

  // 2. Existing global warehouse search logic
  if (!warehouseSearchQuery) return true;
  const q = warehouseSearchQuery.toLowerCase();
  if (w.name.toLowerCase().includes(q) || w.address.toLowerCase().includes(q)) return true;
  return p?.name.toLowerCase().includes(q) || stk.sku.toLowerCase().includes(q);
});

                        const isExpanded = expandedWarehouseId === w.id;

                        return (
                          <div key={w.id} className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col transition-all duration-300">
                             {/* ACCORDION HEADER */}
                             <button 
                               onClick={() => setExpandedWarehouseId(isExpanded ? null : w.id)}
                               className="w-full px-5 py-4 flex items-center justify-between hover:bg-slate-50 transition-colors text-left"
                             >
                                <div className="flex-1 min-w-0 pr-4">
                                   <div className="font-black text-slate-900 uppercase text-sm truncate">{w.name}</div>
                                   <div className="text-[10px] font-bold text-slate-500 mt-1 truncate">{w.address || `WH-${w.id.toString().padStart(3, '0')}`}</div>
                                </div>
                                <div className="shrink-0 text-slate-400 bg-slate-100 p-2 rounded-full">
                                  <svg className={`w-4 h-4 transform transition-transform duration-300 ${isExpanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                     <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M19 9l-7 7-7-7" />
                                  </svg>
                                </div>
                             </button>

                             {/* ACCORDION BODY (STOCKS) */}
                             {isExpanded && (
                               <div className="px-5 pb-5 pt-2 border-t border-slate-100 bg-slate-50 animate-in slide-in-from-top-2">
                                 <div className="flex justify-between items-center mb-3 gap-3">
  <div className="text-[9px] font-black text-slate-400 uppercase tracking-widest shrink-0">
    Stored Assets ({filteredWhStocks.length})
  </div>
  <input 
    type="text" 
    placeholder="Filter this hub..." 
    value={localAccordionSearch[w.id] || ''} 
    onChange={(e) => setLocalAccordionSearch(prev => ({ ...prev, [w.id]: e.target.value }))} 
    className="w-full max-w-[160px] px-2.5 py-1.5 bg-white border border-slate-200 rounded-md text-[10px] font-bold uppercase outline-none focus:border-slate-400 shadow-sm"
  />
</div>
                                  <div className="flex flex-col gap-2 max-h-64 overflow-y-auto pr-1">
                                    {whStocks.length === 0 ? ( 
                                      <span className="text-xs text-slate-400 font-medium italic">Facility is currently empty.</span> 
                                    ) : filteredWhStocks.length === 0 && warehouseSearchQuery ? ( 
                                      <span className="text-xs text-slate-400 font-medium italic">No matching items inside.</span> 
                                    ) : (
                                      filteredWhStocks.map(stk => {
                                        const p = products.find(prod => Number(prod.id) === Number(stk.productId) || String(prod.sku) === String(stk.sku));
                                        return (
                                          <div key={stk.id} className="flex justify-between items-center bg-white p-2.5 rounded-xl border border-slate-200 shadow-sm">
                                         <div className="flex flex-col min-w-0 flex-1 mr-3 items-start">
  <div className="text-xs font-bold uppercase text-slate-900 truncate w-full">{p?.name || stk.sku}</div>
  <div className="mt-1.5 font-mono text-[10px] font-black text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-100 shadow-sm">{p?.sku}</div>
</div>
                                            <div className="text-xs font-black text-blue-700 bg-blue-50 px-2.5 py-1 rounded-lg border border-blue-100 shrink-0 shadow-sm">
                                              {stk.quantity} <span className="text-[8px] text-blue-400">{p?.unit}</span>
                                            </div>
                                          </div>
                                        )
                                      })
                                    )}
                                  </div>
                               </div>
                             )}
                          </div>
                        );
                      })}
                    </div>
                 )}
              </div>
            </div>
          )}

        </main>
      </div>

      {/* NEW P.O. PLACEMENT MODAL */}
      {placementPo && (
        <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-[200] flex justify-center items-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-4xl flex flex-col overflow-hidden max-h-[90vh] animate-in zoom-in-95 duration-200">
            <div className="p-6 border-b border-sky-100 flex justify-between items-center bg-sky-500 text-white shrink-0">
              <div>
                <h3 className="text-xl font-black uppercase tracking-tight">Route Delivery: {placementPo.poNumber}</h3>
                <p className="text-[10px] font-bold text-sky-100 uppercase tracking-widest mt-1">Assign arriving stock to specific facilities</p>
              </div>
              <button onClick={() => setPlacementPo(null)} className="p-1.5 bg-black/10 hover:bg-black/20 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={handlePlacePoItems} className="flex-1 overflow-y-auto bg-slate-50 flex flex-col p-6 gap-4">
              <div className="bg-sky-50 border border-sky-200 text-sky-800 p-4 rounded-xl text-xs font-bold mb-2">
                {placementPo.goodsReceiptId
                  ? 'Only QC accepted, unplaced goods are listed. Held and rejected quantities remain in quarantine.'
                  : "Note: Any items marked as 'Shortage' during receiving have been excluded. Items completely missing from the Master Catalog will be skipped."}
              </div>
              {placementPo.items.filter((i: any) => i.confirmedQty && i.confirmedQty > 0).map((item: any) => {
                const prodExists = products.some(p => p.sku === item.sku || String(p.id) === String(item.productId));
                return (
                  <div key={item.id} className={`bg-white p-5 rounded-2xl border shadow-sm flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 ${!prodExists ? 'border-rose-200 bg-rose-50/30 opacity-70' : 'border-slate-200'}`}>
                    <div>
                      <div className="text-sm font-black uppercase text-slate-900">{item.productName}</div>
                      <div className="text-[10px] font-bold text-slate-500 mt-1 uppercase tracking-widest">{item.sku}</div>
                      {placementPo.goodsReceiptId && <div className="text-xs text-slate-500 mt-1">Batch: {item.batchNumber || '—'} · Expiry: {item.expirationDate?.slice(0, 10) || '—'}</div>}
                      {!prodExists && <div className="text-[10px] font-bold text-rose-500 mt-1 uppercase tracking-widest">NOT IN CATALOG - WILL BE SKIPPED</div>}
                    </div>
                    <div className="flex items-center gap-4 w-full sm:w-auto">
                      <div className="text-center bg-slate-100 px-4 py-2 rounded-xl shrink-0 border border-slate-200">
                        <span className="block text-[9px] font-black text-slate-500 uppercase tracking-widest">Verified Qty</span>
                        <span className="text-lg font-black text-slate-900">{item.confirmedQty}</span>
                      </div>
                      <div className="flex-1 sm:w-56">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block mb-1">Destination Facility</label>
                        <select 
                          disabled={!prodExists}
                          value={placementDestinations[item.id] || 'MASTER'} 
                          onChange={(e) => setPlacementDestinations({...placementDestinations, [item.id]: e.target.value})} 
                          className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-sky-500 cursor-pointer disabled:bg-slate-100"
                        >
                          <option value="MASTER">Master Office / Main</option>
                          {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                        </select>
                      </div>
                    </div>
                  </div>
                )
              })}
              <button type="submit" disabled={isProcessing} className="mt-4 py-4 bg-sky-600 text-white rounded-xl font-black uppercase tracking-wider hover:bg-sky-700 transition-colors shadow-md disabled:opacity-50">
                {isProcessing ? 'Processing Routing...' : 'Confirm Stock Placement'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* BULK PRICING MODAL */}
      {isAuthorizedAdmin && bulkPricingModal.isOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-sm flex flex-col animate-in zoom-in-95 duration-200 overflow-hidden">
            <div className="p-6 border-b border-slate-100 flex justify-between items-center bg-amber-50">
              <h2 className="text-xl font-black text-amber-900 uppercase tracking-tight">Bulk Pricing</h2>
              <button onClick={() => setBulkPricingModal({ isOpen: false, tier: '', percentage: '' })} className="p-2 text-amber-400 hover:text-amber-600 hover:bg-amber-100 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={handleBulkPricingSubmit} className="p-8 flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Target Tier *</label>
                <select required value={bulkPricingModal.tier} onChange={e=>setBulkPricingModal({...bulkPricingModal, tier: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-amber-500 shadow-sm cursor-pointer bg-white">
                  <option value="">Select Tier...</option>
                  {customerCategories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Adjustment (%) *</label>
                <input required type="number" step="0.01" value={bulkPricingModal.percentage} onChange={e=>setBulkPricingModal({...bulkPricingModal, percentage: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-black outline-none focus:ring-2 focus:ring-amber-500 shadow-sm" placeholder="e.g. 10 or -5" />
                <span className="text-[9px] font-medium text-slate-400 mt-1">Calculated from the current Tier Price (or Cost Price if unset).</span>
              </div>

              <button type="submit" disabled={isProcessing} className="mt-4 w-full py-3.5 bg-amber-500 text-white rounded-xl font-bold uppercase tracking-wider hover:bg-amber-600 transition-colors shadow-sm disabled:opacity-50">Apply to All Products</button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: ADD/EDIT PRODUCT */}
      {manageCategories && isAuthorizedAdmin && workspaceCategories && (
        <ProductCategoryManager
          categories={workspaceCategories}
          onCreate={saveCategory}
          onUpdate={(id, changes) => saveCategory(changes, id)}
          onMove={(id, changes) => saveCategory(changes, id)}
          deleting={deletingCategory}
          renderDelete={(category, disabled, onDeleted) => (
            <ProductCategoryDelete
              key={category.id}
              category={category}
              categories={categories}
              productCount={category.productCount ?? products.filter((product) => categoryFor(product)?.id === category.id).length}
              disabled={disabled}
              onDelete={async (replacementId) => {
                await deleteCategory(category, replacementId);
                onDeleted();
              }}
            />
          )}
          onClose={() => setManageCategories(false)}
        />
      )}
      {productModal.isOpen && (
        <div className="item-editor-overlay">
          <div className="item-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="item-editor-title">
            <header className="item-editor-header">
              <div>
                <h2 id="item-editor-title">{productModal.editingId === null ? 'Register new item' : 'Edit master record'}</h2>
                {productModal.editingId !== null && <p>{productForm.sku} · {productForm.name}</p>}
              </div>
              <button type="button" className="item-editor-secondary item-editor-close" aria-label="Close product editor" disabled={isProcessing} onClick={() => setProductModal({ isOpen: false, editingId: null })}>×</button>
            </header>
            {canViewPostingAccounts && productModal.editingId !== null ? (
              <ProductPostingAccounts
                key={JSON.stringify([selectedCompany, productModal.editingId])}
                api={API_BASE_URL}
                company={selectedCompany}
                productId={productModal.editingId}
                canWrite={canEditPostingAccounts}
              >
                {renderProductEditor}
              </ProductPostingAccounts>
            ) : renderProductEditor()}
          </div>
        </div>
      )}

      {/* WAREHOUSE DIRECTORY MODALS */}
      {activeWarehouseModal === 'REGISTER' && isAuthorizedAdmin && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg flex flex-col animate-in zoom-in-95 duration-200 overflow-hidden">
            <div className="p-6 border-b border-slate-100 flex justify-between items-center bg-slate-50">
              <h2 className="text-xl font-black text-slate-900 uppercase tracking-tight">{editingWarehouseId ? 'Edit Warehouse' : 'Register Warehouse'}</h2>
              <button onClick={() => { setActiveWarehouseModal(null); setEditingWarehouseId(null); }} className="p-2 text-slate-400 hover:text-rose-500 hover:bg-rose-50 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={async (e) => {
              e.preventDefault();
              setIsProcessing(true);
              try {
                const url = editingWarehouseId ? `${API_BASE_URL}/warehouses/${editingWarehouseId}` : `${API_BASE_URL}/warehouses`;
                const method = editingWarehouseId ? 'PATCH' : 'POST';
                const response = await fetch(url, { method, headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...warehouseForm, company: selectedCompany }) });
                if (response.ok) {
                  showToast(`Warehouse ${editingWarehouseId ? 'updated' : 'registered'}.`, "success");
                  setWarehouseForm({ name: '', address: '', status: 'Active' });
                  setEditingWarehouseId(null);
                  setActiveWarehouseModal(null);
                  fetchAllData();
                }
              } catch (e) { showToast("Failed to process warehouse.", "error"); }
              finally { setIsProcessing(false); }
            }} className="p-8 flex flex-col gap-5">
              <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Facility Name</label><input required type="text" value={warehouseForm.name} onChange={e=>setWarehouseForm({...warehouseForm, name: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-blue-500 shadow-sm" placeholder="e.g. Main Depot" /></div>
              <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Physical Address</label><input required type="text" value={warehouseForm.address} onChange={e=>setWarehouseForm({...warehouseForm, address: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-blue-500 shadow-sm" placeholder="Complete address..." /></div>
              <button type="submit" disabled={isProcessing} className="mt-4 w-full py-3.5 bg-slate-900 text-white rounded-xl font-bold uppercase tracking-wider hover:bg-slate-800 transition-colors shadow-sm disabled:opacity-50">{editingWarehouseId ? 'Update' : 'Save'}</button>
            </form>
          </div>
        </div>
      )}

      {/* ADJUST HUB STOCK MODAL */}
      {activeWarehouseModal === 'ADJUST' && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg flex flex-col animate-in zoom-in-95 duration-200 overflow-hidden">
            <div className="p-6 border-b border-slate-100 flex justify-between items-center bg-indigo-50">
              <h2 className="text-xl font-black text-indigo-900 uppercase tracking-tight">Adjust Hub Stock</h2>
              <button onClick={() => { setActiveWarehouseModal(null); setDirectStockForm({ warehouseId: '', productId: '', quantity: '' }); setProductSearchTerm(''); }} className="p-2 text-indigo-400 hover:text-indigo-600 hover:bg-indigo-100 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={handleDirectStockSubmit} className="p-8 flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Select Warehouse</label>
                <select required value={directStockForm.warehouseId} onChange={e=>setDirectStockForm({...directStockForm, warehouseId: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm cursor-pointer bg-white">
                  <option value="">Choose facility...</option>
                  {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              </div>
              <div className="flex flex-col gap-1.5 relative">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Search Product</label>
                <input type="text" placeholder="Search SKU or Name..." value={productSearchTerm} onChange={e => { setProductSearchTerm(e.target.value); setIsProductDropdownOpen(true); }} onClick={() => setIsProductDropdownOpen(true)} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm" />
                {isProductDropdownOpen && productSearchTerm && (
                  <div className="absolute top-full left-0 right-0 mt-1 max-h-48 overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-xl z-10">
                    {filteredProductsForDropdown.length === 0 ? (
                      <div className="p-3 text-xs text-slate-400 font-medium">No items found.</div>
                    ) : (
                      filteredProductsForDropdown.map(p => (
                        <div key={p.id} onClick={() => { setDirectStockForm({...directStockForm, productId: String(p.id)}); setProductSearchTerm(`${p.sku} - ${p.name}`); setIsProductDropdownOpen(false); }} className="p-3 hover:bg-indigo-50 cursor-pointer border-b border-slate-50 last:border-0 flex justify-between items-center transition-colors">
                          <div className="font-bold text-xs text-slate-800 uppercase">{p.name}</div>
                          <div className="text-[10px] font-mono text-slate-400 bg-slate-100 px-2 py-0.5 rounded">{p.sku}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Adjustment Quantity (Use - for negative)</label>
                <input required type="number" value={directStockForm.quantity} onChange={e=>setDirectStockForm({...directStockForm, quantity: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-black outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm" placeholder="e.g. 50 or -10" />
              </div>
              <button type="submit" disabled={isProcessing || !directStockForm.productId} className="mt-4 w-full py-3.5 bg-indigo-600 text-white rounded-xl font-bold uppercase tracking-wider hover:bg-indigo-700 transition-colors shadow-sm disabled:opacity-50">Apply Adjustment</button>
            </form>
          </div>
        </div>
      )}

      {/* TRANSFER BETWEEN HUBS MODAL */}
      {activeWarehouseModal === 'TRANSFER' && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg flex flex-col animate-in zoom-in-95 duration-200 overflow-hidden">
            <div className="p-6 border-b border-slate-100 flex justify-between items-center bg-amber-50">
              <h2 className="text-xl font-black text-amber-900 uppercase tracking-tight">Inter-Hub Transfer</h2>
              <button onClick={() => { setActiveWarehouseModal(null); setHubTransferForm({ sourceId: '', destId: '', productId: '', quantity: '' }); setHubTransferSearch(''); }} className="p-2 text-amber-400 hover:text-amber-600 hover:bg-amber-100 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={handleHubTransferSubmit} className="p-8 flex flex-col gap-5">
              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Source (From)</label>
                  <select required value={hubTransferForm.sourceId} onChange={e=>setHubTransferForm({...hubTransferForm, sourceId: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-xs font-bold outline-none focus:ring-2 focus:ring-amber-500 shadow-sm cursor-pointer bg-white">
                    <option value="">Select...</option>
                    {warehouses.map(w => <option key={w.id} value={w.id} disabled={w.id === hubTransferForm.destId}>{w.name}</option>)}
                  </select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Destination (To)</label>
                  <select required value={hubTransferForm.destId} onChange={e=>setHubTransferForm({...hubTransferForm, destId: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-xs font-bold outline-none focus:ring-2 focus:ring-amber-500 shadow-sm cursor-pointer bg-white">
                    <option value="">Select...</option>
                    {warehouses.map(w => <option key={w.id} value={w.id} disabled={w.id === hubTransferForm.sourceId}>{w.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="flex flex-col gap-1.5 relative">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Search Product</label>
                <input type="text" placeholder="Search SKU or Name..." value={hubTransferSearch} onChange={e => { setHubTransferSearch(e.target.value); setIsHubDropdownOpen(true); }} onClick={() => setIsHubDropdownOpen(true)} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-amber-500 shadow-sm" />
                {isHubDropdownOpen && hubTransferSearch && (
                  <div className="absolute top-full left-0 right-0 mt-1 max-h-48 overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-xl z-10">
                    {filteredProductsForHubDropdown.length === 0 ? (
                      <div className="p-3 text-xs text-slate-400 font-medium">No items found.</div>
                    ) : (
                      filteredProductsForHubDropdown.map(p => (
                        <div key={p.id} onClick={() => { setHubTransferForm({...hubTransferForm, productId: String(p.id)}); setHubTransferSearch(`${p.sku} - ${p.name}`); setIsHubDropdownOpen(false); }} className="p-3 hover:bg-amber-50 cursor-pointer border-b border-slate-50 last:border-0 flex justify-between items-center transition-colors">
                          <div className="font-bold text-xs text-slate-800 uppercase">{p.name}</div>
                          <div className="text-[10px] font-mono text-slate-400 bg-slate-100 px-2 py-0.5 rounded">{p.sku}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold uppercase text-slate-500 tracking-wider">Transfer Quantity</label>
                <input required type="number" min="1" value={hubTransferForm.quantity} onChange={e=>setHubTransferForm({...hubTransferForm, quantity: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl text-sm font-black outline-none focus:ring-2 focus:ring-amber-500 shadow-sm" placeholder="Positive numbers only..." />
              </div>
              <button type="submit" disabled={isProcessing || !hubTransferForm.productId} className="mt-4 w-full py-3.5 bg-amber-500 text-white rounded-xl font-bold uppercase tracking-wider hover:bg-amber-600 transition-colors shadow-sm disabled:opacity-50">Transfer Stock</button>
            </form>
          </div>
        </div>
      )}

      {/* OMNI MODAL: TRANSACT STOCK */}
      {txModal.isOpen && txModal.products.length > 0 && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
          <div className={`bg-white rounded-3xl shadow-2xl w-full flex flex-col animate-in zoom-in-95 duration-200 overflow-hidden ${txModal.products.length > 1 ? 'max-w-4xl' : 'max-w-lg'}`}>
            <div className={`p-6 border-b border-white/10 flex justify-between items-center ${txModal.type === 'RECEIVE' ? 'bg-emerald-500 text-white' : txModal.type === 'RETURN' ? 'bg-sky-500 text-white' : txModal.type === 'ISSUE' ? 'bg-rose-500 text-white' : 'bg-indigo-500 text-white'}`}>
              <h2 className="text-xl font-black uppercase tracking-tight">{txModal.type} BATCH ({txModal.products.length} Items)</h2>
              <button onClick={() => setTxModal({ isOpen: false, products: [], type: 'RECEIVE' })} className="p-1.5 bg-black/10 hover:bg-black/20 rounded-full transition-colors">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={async (e) => {
              e.preventDefault();
              if (txModal.products.length === 0) return;
              setIsProcessing(true);

              const apiPromises: Promise<any>[] = []; 
              let nextProducts = [...products];
              let nextHubStock = [...hubStock];

              try {
                for (const prod of txModal.products) {
                  let currentMasterStock = Number(prod.currentStock) || 0;
                  const pIdx = nextProducts.findIndex(p => p.id === prod.id);

                  if (txModal.type === 'ADJUST') {
                    const adjQ = Number(movQtys[prod.id]);
                    if (isNaN(adjQ) || adjQ < 0) continue;
                    const delta = Math.abs(adjQ - currentMasterStock);
                    if (delta === 0) continue;

                    currentMasterStock = adjQ;
                    if(pIdx > -1) nextProducts[pIdx].currentStock = currentMasterStock;

                    apiPromises.push(fetch(`${API_BASE_URL}/products/${prod.id}`, { method: 'PATCH', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentStock: currentMasterStock }) }));
                    apiPromises.push(fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: 'ADJUST', quantity: delta, previousStock: prod.currentStock, newStock: currentMasterStock, reference: txForm.reference, remarks: txForm.remarks, user: loginUsername, company: selectedCompany, warehouseId: null }) }));
                    continue;
                  }

                  const q = Number(movQtys[prod.id]) || 0;
                  if (q <= 0) continue;

                  const source = movForm.sourceId;
                  const dest = movForm.destId;

                  if (!source || !dest) throw new Error("Source and Destination must be fully assigned.");
                  if (source === dest) throw new Error("Cannot move stock to the exact same location.");

                  const prevMasterForLog = currentMasterStock;

                  // 1. DEDUCT FROM SOURCE
                  if (source === 'MASTER') {
                    if (currentMasterStock < q) throw new Error(`Not enough Master Stock for ${prod.sku}.`);
                    currentMasterStock -= q;
                  } else if (source !== 'EXTERNAL') {
                    const sourceStock = hubStock.find(h => String(h.warehouseId) === String(source) && Number(h.productId) === Number(prod.id))?.quantity || 0;
                    if (sourceStock < q) throw new Error(`Not enough stock of ${prod.sku} in Source Location.`);
                    const sIdx = nextHubStock.findIndex(h => String(h.warehouseId) === String(source) && Number(h.productId) === Number(prod.id));
                    if(sIdx > -1) nextHubStock[sIdx].quantity -= q;
                    apiPromises.push(fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: source, productId: prod.id, sku: prod.sku, quantity: -q }) }));
                  }

                  // 2. ADD TO DESTINATION
                  if (dest === 'MASTER') {
                    currentMasterStock += q;
                  } else if (dest !== 'EXTERNAL') {
                    const dIdx = nextHubStock.findIndex(h => String(h.warehouseId) === String(dest) && Number(h.productId) === Number(prod.id));
                    if(dIdx > -1) nextHubStock[dIdx].quantity += q;
                    else nextHubStock.push({ id: 'temp', warehouseId: dest, productId: prod.id, sku: prod.sku, quantity: q });
                    apiPromises.push(fetch(`${API_BASE_URL}/warehouse-stock`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ company: selectedCompany, warehouseId: dest, productId: prod.id, sku: prod.sku, quantity: q }) }));
                  }

                  // 3. LOG MOVEMENT
                  const logWarehouseId = (dest !== 'MASTER' && dest !== 'EXTERNAL') ? dest : ((source !== 'MASTER' && source !== 'EXTERNAL') ? source : null);
                  apiPromises.push(fetch(`${API_BASE_URL}/inventory-movements`, { method: 'POST', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: prod.id, productName: prod.name, sku: prod.sku, type: txModal.type, quantity: q, previousStock: prevMasterForLog, newStock: currentMasterStock, reference: txForm.reference, remarks: txForm.remarks, user: loginUsername, company: selectedCompany, warehouseId: logWarehouseId, batchNumber: txForm.batchNumber, expirationDate: txForm.expirationDate }) }));

                  // 4. MASTER STOCK PATCH
                  if (currentMasterStock !== (Number(prod.currentStock) || 0)) {
                    if(pIdx > -1) nextProducts[pIdx].currentStock = currentMasterStock;
                    apiPromises.push(fetch(`${API_BASE_URL}/products/${prod.id}`, { method: 'PATCH', headers: { ...getApiAuthHeaders(), 'x-company': selectedCompany, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentStock: currentMasterStock }) }));
                  }
                }

                setProducts(nextProducts);
                setHubStock(nextHubStock);
                setTxModal({ isOpen: false, products: [], type: 'RECEIVE' });
                setSelectedProductIds([]);
                showToast(`Transactions successfully logged.`, "success");

                Promise.all(apiPromises).then(() => fetchAllData()).catch(() => {
                  showToast("Warning: Background sync delay. Verifying data.", "error");
                  fetchAllData(); 
                });

              } catch (e: any) { showToast(e.message || "Validation failed.", "error"); } 
              finally { setIsProcessing(false); }
            }} className="p-8 flex flex-col gap-6 max-h-[75vh] overflow-y-auto bg-slate-50">
              
              {txModal.type !== 'ADJUST' && (
                <div className={`grid grid-cols-2 gap-5 p-5 rounded-2xl border ${txModal.type === 'RECEIVE' ? 'bg-emerald-50 border-emerald-200' : txModal.type === 'RETURN' ? 'bg-sky-50 border-sky-200' : 'bg-rose-50 border-rose-200'}`}>
                  <div className="flex flex-col gap-1.5">
                    <label className={`text-[10px] font-bold uppercase tracking-wider ${txModal.type === 'RECEIVE' ? 'text-emerald-700' : txModal.type === 'RETURN' ? 'text-sky-700' : 'text-rose-700'}`}>From (Source Location)</label>
                    {txModal.type === 'RETURN' ? (
                       <div className="px-4 py-3 border border-slate-200 rounded-xl font-bold bg-white text-slate-800 shadow-sm">Master / Office Stock</div>
                    ) : (
                       <select required value={movForm.sourceId} onChange={e=>setMovForm({...movForm, sourceId: e.target.value})} className="px-4 py-3 border border-white/50 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-slate-400 cursor-pointer">
                         <option value="">Select Source...</option>
                         {txModal.type === 'RECEIVE' && <option value="EXTERNAL">External Supplier</option>}
                         {txModal.type === 'ISSUE' && <option value="MASTER">Master / Office Stock</option>}
                         {warehouses.map(w => <option key={w.id} value={w.id} disabled={movForm.destId === String(w.id)}>{w.name}</option>)}
                       </select>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className={`text-[10px] font-bold uppercase tracking-wider ${txModal.type === 'RECEIVE' ? 'text-emerald-700' : txModal.type === 'RETURN' ? 'text-sky-700' : 'text-rose-700'}`}>To (Destination Location)</label>
                    {txModal.type === 'ISSUE' ? (
                       <div className="px-4 py-3 border border-slate-200 rounded-xl font-bold bg-white text-slate-800 shadow-sm">External (Client / Buyer)</div>
                    ) : (
                       <select required value={movForm.destId} onChange={e=>setMovForm({...movForm, destId: e.target.value})} className="px-4 py-3 border border-white/50 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-slate-400 cursor-pointer">
                         <option value="">Select Destination...</option>
                         <option value="MASTER">Master / Office Stock</option>
                         {warehouses.map(w => <option key={w.id} value={w.id} disabled={movForm.sourceId === String(w.id)}>{w.name}</option>)}
                       </select>
                    )}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-3">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  {txModal.type === 'ADJUST' ? 'Specify True Physical Counts' : 'Quantities To Transact'}
                </div>
                {txModal.products.map(p => {
                  const totalHubStock = hubStock.filter(h => (String(h.productId) === String(p.id) || String(h.sku) === String(p.sku)) && warehouses.some(w => String(w.id) === String(h.warehouseId))).reduce((acc, val) => acc + val.quantity, 0);
                  return (
                    <div key={p.id} className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                      <div>
                        <div className="text-base font-black uppercase text-slate-900">{p.name}</div>
                        <div className="text-xs font-semibold text-slate-500 mt-0.5">{p.sku} | Current Master: <strong className="text-blue-600">{p.currentStock} {p.unit}</strong> | Total Hubs: <strong className="text-slate-700">{totalHubStock} {p.unit}</strong></div>
                      </div>
                      <div className="w-full sm:w-auto flex flex-col gap-1">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                          {txModal.type === 'ADJUST' ? 'New True Master Stock' : `Quantity to ${txModal.type}`}
                        </label>
                        <input type="number" min={txModal.type === 'ADJUST' ? "0" : "1"} required placeholder="Enter quantity..." value={movQtys[p.id] !== undefined ? movQtys[p.id] : ''} onChange={e=>setMovQtys({...movQtys, [p.id]: e.target.value})} className={`px-4 py-2.5 border rounded-xl font-black outline-none focus:ring-2 text-slate-900 shadow-sm w-full sm:w-44 text-lg ${txModal.type === 'ADJUST' ? 'border-indigo-300 bg-indigo-50 focus:ring-indigo-500' : 'border-slate-300 focus:ring-blue-500 bg-slate-50 focus:bg-white'}`} />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 border-t border-slate-200 pt-6 mt-2">
                <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Ref #</label><input type="text" value={txForm.reference} onChange={e=>setTxForm({...txForm, reference: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-blue-500" /></div>
                <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Remarks</label><input type="text" value={txForm.remarks} onChange={e=>setTxForm({...txForm, remarks: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-blue-500" /></div>
                {txModal.type !== 'ADJUST' && (
                  <>
                    <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Batch</label><input type="text" value={txForm.batchNumber} onChange={e=>setTxForm({...txForm, batchNumber: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-blue-500 uppercase" /></div>
                    <div className="flex flex-col gap-1.5"><label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Exp Date</label><input type="date" value={txForm.expirationDate} onChange={e=>setTxForm({...txForm, expirationDate: e.target.value})} className="px-4 py-3 border border-slate-200 rounded-xl font-bold outline-none bg-white shadow-sm focus:ring-2 focus:ring-blue-500 text-slate-700" /></div>
                  </>
                )}
              </div>
              <button type="submit" disabled={isProcessing} className="py-4 bg-slate-900 text-white rounded-xl font-black uppercase tracking-wider hover:bg-slate-800 transition-colors shadow-md disabled:opacity-50 mt-4">Confirm {txModal.type}</button>
            </form>
          </div>
        </div>
      )}

    </div>
  );
}

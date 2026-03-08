import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// Custom APIs for renderer
const api = {
  inventory: {
    init: () => ipcRenderer.invoke('inventory:init'),
    createProduct: (payload) => ipcRenderer.invoke('inventory:products:create', payload),
    listProducts: () => ipcRenderer.invoke('inventory:products:list'),
    deleteProduct: (payload) => ipcRenderer.invoke('inventory:products:delete', payload),
    createSupplier: (payload) => ipcRenderer.invoke('inventory:suppliers:create', payload),
    listSuppliers: () => ipcRenderer.invoke('inventory:suppliers:list'),
    createCustomer: (payload) => ipcRenderer.invoke('inventory:customers:create', payload),
    listCustomers: () => ipcRenderer.invoke('inventory:customers:list'),
    createEmployee: (payload) => ipcRenderer.invoke('inventory:employees:create', payload),
    listEmployees: () => ipcRenderer.invoke('inventory:employees:list'),
    updateEmployee: (payload) => ipcRenderer.invoke('inventory:employees:update', payload),
    deleteEmployee: (payload) => ipcRenderer.invoke('inventory:employees:delete', payload),
    listStock: () => ipcRenderer.invoke('inventory:stock:list'),
    createPurchase: (payload) => ipcRenderer.invoke('inventory:purchases:create', payload),
    listPurchases: () => ipcRenderer.invoke('inventory:purchases:list'),
    updatePurchase: (payload) => ipcRenderer.invoke('inventory:purchases:update', payload),
    deletePurchase: (payload) => ipcRenderer.invoke('inventory:purchases:delete', payload),
    createSale: (payload) => ipcRenderer.invoke('inventory:sales:create', payload),
    listSales: () => ipcRenderer.invoke('inventory:sales:list'),
    updateSale: (payload) => ipcRenderer.invoke('inventory:sales:update', payload),
    deleteSale: (payload) => ipcRenderer.invoke('inventory:sales:delete', payload),
    createPayment: (payload) => ipcRenderer.invoke('inventory:payments:create', payload),
    listPayments: () => ipcRenderer.invoke('inventory:payments:list'),
    createJournalEntries: (payload) => ipcRenderer.invoke('inventory:journal:create', payload),
    createProduction: (payload) => ipcRenderer.invoke('inventory:production:create', payload),
    deleteProductionRecord: (payload) => ipcRenderer.invoke('inventory:production:delete', payload),
    listProductions: () => ipcRenderer.invoke('inventory:production:list'),
    createConsumption: (payload) => ipcRenderer.invoke('inventory:consumption:create', payload),
    getConsumption: () => ipcRenderer.invoke('inventory:consumption:list'),
    deleteConsumption: (payload) => ipcRenderer.invoke('inventory:consumption:delete', payload),
    updateConsumption: (payload) => ipcRenderer.invoke('inventory:consumption:update', payload),
    createMTItem: (payload) => ipcRenderer.invoke('inventory:mt:create', payload),
    getMTItems: () => ipcRenderer.invoke('inventory:mt:list'),
    deleteMTItem: (payload) => ipcRenderer.invoke('inventory:mt:delete', payload),
    updateMTItem: (payload) => ipcRenderer.invoke('inventory:mt:update', payload),
    listStockMovements: (payload) => ipcRenderer.invoke('inventory:stock-movements:list', payload),
    listLedger: (payload) => ipcRenderer.invoke('inventory:ledger:list', payload),
    reset: () => ipcRenderer.invoke('inventory:reset'),
    createStockMovement: (payload) =>
      ipcRenderer.invoke(
        'db:run',
        'INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          payload.productId,
          payload.type,
          payload.quantity,
          payload.rate,
          payload.total,
          payload.referenceType || 'adjustment',
          payload.referenceId || null,
          payload.date,
          payload.description
        ]
      ),
    updateStock: (payload) =>
      ipcRenderer.invoke(
        'db:run',
        'UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?',
        [payload.quantity, new Date().toISOString(), payload.productId]
      ),
    getTrialBalance: (payload) => ipcRenderer.invoke('inventory:trial-balance', payload),
    getOpeningBalanceTrialBalance: (payload) =>
      ipcRenderer.invoke('inventory:opening-balance-trial-balance', payload)
  },
  dbAsync: {
    run: (sql, params = []) => ipcRenderer.invoke('db:run', sql, params),
    get: (sql, params = []) => ipcRenderer.invoke('db:get', sql, params),
    query: (sql, params = []) => ipcRenderer.invoke('db:query', sql, params)
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
    contextBridge.exposeInMainWorld('dbAsync', api.dbAsync)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
  // @ts-ignore (define in dts)
  window.dbAsync = api.dbAsync
}

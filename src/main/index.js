import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import {
  initDb,
  run,
  get,
  query,
  createProduct,
  listProducts,
  deleteProduct,
  createSupplier,
  listSuppliers,
  createCustomer,
  listCustomers,
  createEmployee,
  listEmployees,
  updateEmployee,
  deleteEmployee,
  getStock,
  createPurchase,
  listPurchases,
  updatePurchase,
  deletePurchase,
  createSale,
  listSales,
  updateSale,
  deleteSale,
  createPayment,
  listPayments,
  createJournalEntries,
  getStockMovements,
  getLedger,
  createProduction,
  deleteProductionByCreatedAt,
  listProductions,
  resetDatabase,
  createConsumption,
  getConsumption,
  deleteConsumption,
  updateConsumption,
  createMTItem,
  getMTItems,
  deleteMTItem,
  updateMTItem
} from './database.js'
import { getTrialBalance, getOpeningBalanceTrialBalance } from './trial-balance.js'

function createWindow() {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  initDb()

  ipcMain.on('ping', () => console.log('pong'))

  ipcMain.handle('db:run', (_event, sql, params) => {
    const result = run(sql, params)
    return {
      changes: result.changes,
      lastInsertRowid: result.lastInsertRowid
    }
  })

  ipcMain.handle('db:get', (_event, sql, params) => get(sql, params))
  ipcMain.handle('db:query', (_event, sql, params) => query(sql, params))

  ipcMain.handle('inventory:init', () => initDb())
  ipcMain.handle('inventory:products:create', (_event, payload) => createProduct(payload))
  ipcMain.handle('inventory:products:list', () => listProducts())
  ipcMain.handle('inventory:products:delete', (_event, payload) => deleteProduct(payload?.id))
  ipcMain.handle('inventory:suppliers:create', (_event, payload) => createSupplier(payload))
  ipcMain.handle('inventory:suppliers:list', () => listSuppliers())
  ipcMain.handle('inventory:customers:create', (_event, payload) => createCustomer(payload))
  ipcMain.handle('inventory:customers:list', () => listCustomers())
  ipcMain.handle('inventory:employees:create', (_event, payload) => createEmployee(payload))
  ipcMain.handle('inventory:employees:list', () => listEmployees())
  ipcMain.handle('inventory:employees:update', (_event, payload) =>
    updateEmployee(payload?.id, payload?.name, payload?.address, payload?.salary)
  )
  ipcMain.handle('inventory:employees:delete', (_event, payload) => deleteEmployee(payload?.id))
  ipcMain.handle('inventory:stock:list', () => getStock())
  ipcMain.handle('inventory:purchases:create', (_event, payload) => createPurchase(payload))
  ipcMain.handle('inventory:purchases:list', () => listPurchases())
  ipcMain.handle('inventory:purchases:update', (_event, payload) =>
    updatePurchase(payload?.id, payload?.supplierId, payload?.date)
  )
  ipcMain.handle('inventory:purchases:delete', (_event, payload) => deletePurchase(payload?.id))
  ipcMain.handle('inventory:sales:create', (_event, payload) => createSale(payload))
  ipcMain.handle('inventory:sales:list', () => listSales())
  ipcMain.handle('inventory:sales:update', (_event, payload) =>
    updateSale(payload?.id, payload?.customerId, payload?.date)
  )
  ipcMain.handle('inventory:sales:delete', (_event, payload) => deleteSale(payload?.id))
  ipcMain.handle('inventory:payments:create', (_event, payload) => createPayment(payload))
  ipcMain.handle('inventory:payments:list', () => listPayments())
  ipcMain.handle('inventory:journal:create', (_event, payload) => createJournalEntries(payload))
  ipcMain.handle('inventory:stock-movements:list', (_event, payload) => getStockMovements(payload))
  ipcMain.handle('inventory:ledger:list', (_event, payload) => getLedger(payload))
  ipcMain.handle('inventory:production:create', (_event, payload) => createProduction(payload))
  ipcMain.handle('inventory:production:list', () => listProductions())
  ipcMain.handle('inventory:production:delete', (_event, payload) =>
    deleteProductionByCreatedAt(payload?.createdAt)
  )
  ipcMain.handle('inventory:consumption:create', (_event, payload) => createConsumption(payload))
  ipcMain.handle('inventory:consumption:list', () => getConsumption())
  ipcMain.handle('inventory:consumption:delete', (_event, payload) =>
    deleteConsumption(payload?.id)
  )
  ipcMain.handle('inventory:consumption:update', (_event, payload) =>
    updateConsumption(payload?.id, payload)
  )
  ipcMain.handle('inventory:mt:create', (_event, payload) => createMTItem(payload))
  ipcMain.handle('inventory:mt:list', () => getMTItems())
  ipcMain.handle('inventory:mt:delete', (_event, payload) => deleteMTItem(payload?.id))
  ipcMain.handle('inventory:mt:update', (_event, payload) => updateMTItem(payload))
  ipcMain.handle('inventory:reset', () => resetDatabase())
  ipcMain.handle('inventory:trial-balance', (_event, payload) => getTrialBalance(payload))
  ipcMain.handle('inventory:opening-balance-trial-balance', (_event, payload) =>
    getOpeningBalanceTrialBalance(payload)
  )

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.

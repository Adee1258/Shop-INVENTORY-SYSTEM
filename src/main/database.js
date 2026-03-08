import { app } from 'electron'
import { join } from 'path'
import Database from 'better-sqlite3'

let dbInstance

export function getDb() {
  if (!dbInstance) {
    const dbPath = join(app.getPath('userData'), 'inventory.db')
    dbInstance = new Database(dbPath)
    dbInstance.pragma('journal_mode = WAL')
  }
  return dbInstance
}

function nowIso() {
  return new Date().toISOString()
}

// CONSUMPTION DATABASE FUNCTIONS
export function createConsumption({ itemCode, itemName, damageQty, consumedQty, mtItemId, date }) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const consumptionDate = date || nowIso()

    // Create consumption record
    const result = db
      .prepare(
        `
    INSERT INTO consumption (item_code, item_name, damage_qty, consumed_qty, mt_item_id, date, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `
      )
      .run(itemCode, itemName, damageQty, consumedQty, mtItemId ?? null, consumptionDate, createdAt)

    console.log('DEBUG - Consumption created:', {
      id: result.lastInsertRowid,
      itemCode,
      itemName,
      damageQty,
      consumedQty,
      date
    })

    const totalQty = damageQty + consumedQty
    if (totalQty > 0) {
      // MT items (Empty Carton & Wrapper) are tracked in their own unit (packs).
      // If an MT item exists, validate/deduct using MT quantity and DON'T block on product stock (which may be in base units).
      let mtItem = null
      if (mtItemId) {
        mtItem = db.prepare('SELECT * FROM mt_items WHERE id = ?').get(mtItemId)
      }
      if (!mtItem) {
        mtItem = db
          .prepare(
            "SELECT * FROM mt_items WHERE LOWER(TRIM(item_name)) = LOWER(TRIM(?)) ORDER BY created_at DESC LIMIT 1"
          )
          .get(itemName)
      }
      if (mtItem) {
        const mtCurrentQty = Number(mtItem.quantity || 0)
        if (mtCurrentQty >= totalQty) {
          const newMTQuantity = roundQty(mtCurrentQty - totalQty)
          db.prepare('UPDATE mt_items SET quantity = ? WHERE id = ?').run(newMTQuantity, mtItem.id)
          // Persist linkage for auditability / uniqueness
          if (!mtItemId) {
            db.prepare('UPDATE consumption SET mt_item_id = ? WHERE id = ?').run(mtItem.id, result.lastInsertRowid)
          }
          console.log('DEBUG - MT item updated:', {
            mtItemId: mtItem.id,
            itemName: mtItem.item_name,
            previousQty: mtCurrentQty,
            consumedQty: totalQty,
            newQty: newMTQuantity
          })
        } else {
          console.warn('WARNING - Insufficient MT stock for consumption:', {
            mtItemId: mtItem.id,
            itemName: mtItem.item_name,
            available: mtCurrentQty,
            requested: totalQty
          })
        }
      }

      // Try to find product by item name as well (kept for overall inventory stock)
      // Only deduct from product stock if it has enough quantity.
      const product = db
        .prepare('SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))')
        .get(itemName)
      const productId = product?.id || null

      if (productId) {
        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(productId)
        const currentQty = stock?.quantity || 0
        const avgCost = stock?.avg_cost || 0

        if (currentQty >= totalQty) {
          db.prepare(
            `
            INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
            VALUES (?, 'consumption', ?, ?, ?, 'consumption', ?, ?)
          `
          ).run(productId, -totalQty, avgCost, -totalQty * avgCost, result.lastInsertRowid, createdAt)

          db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
            roundQty(currentQty - totalQty),
            createdAt,
            productId
          )

          console.log('DEBUG - Stock updated for consumption:', {
            productId,
            previousQty: currentQty,
            consumedQty: totalQty,
            newQty: roundQty(currentQty - totalQty)
          })
        } else {
          console.warn('WARNING - Insufficient product stock for consumption (skipped product deduction):', {
            productId,
            available: currentQty,
            requested: totalQty
          })
        }
      }
    }

    return result.lastInsertRowid
  })

  return tx()
}

export function getConsumption() {
  const db = getDb()
  return db
    .prepare(
      `
    SELECT * FROM consumption ORDER BY date DESC, created_at DESC
  `
    )
    .all()
}

export function updateConsumption(id, { itemCode, itemName, damageQty, consumedQty, date }) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Get original consumption record
    const originalConsumption = db.prepare('SELECT * FROM consumption WHERE id = ?').get(id)
    if (!originalConsumption) return false

    const originalTotalQty = originalConsumption.damage_qty + originalConsumption.consumed_qty
    const newTotalQty = damageQty + consumedQty
    const qtyDifference = newTotalQty - originalTotalQty

    // Update consumption record
    const result = db
      .prepare(
        'UPDATE consumption SET item_code = ?, item_name = ?, damage_qty = ?, consumed_qty = ?, date = ? WHERE id = ?'
      )
      .run(itemCode, itemName, damageQty, consumedQty, date, id)

    console.log('DEBUG - Consumption updated:', {
      id,
      itemCode,
      itemName,
      damageQty,
      consumedQty,
      date,
      originalTotalQty,
      newTotalQty,
      qtyDifference
    })

    // Update product/MT stocks if quantity changed
    if (qtyDifference !== 0) {
      // MT item adjustment (prefer ID linkage; fallback to name)
      let mtItem = null
      if (originalConsumption.mt_item_id) {
        mtItem = db.prepare('SELECT * FROM mt_items WHERE id = ?').get(originalConsumption.mt_item_id)
      }
      if (!mtItem) {
        mtItem = db
          .prepare(
            "SELECT * FROM mt_items WHERE LOWER(TRIM(item_name)) = LOWER(TRIM(?)) ORDER BY created_at DESC LIMIT 1"
          )
          .get(itemName)
      }
      if (mtItem) {
        const newMTQuantity = Math.max(0, roundQty((mtItem.quantity || 0) - qtyDifference))
        db.prepare('UPDATE mt_items SET quantity = ? WHERE id = ?').run(newMTQuantity, mtItem.id)
        // Ensure linkage stays correct
        if (!originalConsumption.mt_item_id) {
          db.prepare('UPDATE consumption SET mt_item_id = ? WHERE id = ?').run(mtItem.id, id)
        }
        console.log('DEBUG - MT item adjusted for consumption update:', {
          mtItemId: mtItem.id,
          itemName: mtItem.item_name,
          previousQty: mtItem.quantity,
          qtyDifference,
          newQty: newMTQuantity
        })
      }

      const product = db
        .prepare('SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))')
        .get(itemName)
      if (product) {
        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(product.id)
        const currentQty = stock?.quantity || 0

        // Calculate new stock quantity
        const newStockQty = roundQty(currentQty - qtyDifference)

        if (newStockQty >= 0) {
          // Update stock
          db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
            newStockQty,
            nowIso(),
            product.id
          )

          // Create stock movement for the adjustment
          db.prepare(
            'INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          ).run(
            product.id,
            'consumption_adjustment',
            -qtyDifference,
            stock?.avg_cost || 0,
            -qtyDifference * (stock?.avg_cost || 0),
            'consumption',
            id,
            nowIso()
          )

          console.log('DEBUG - Stock adjusted for consumption update:', {
            productId: product.id,
            previousQty: currentQty,
            qtyDifference,
            newQty: newStockQty
          })
        } else {
          console.warn('WARNING - Insufficient stock for consumption update:', {
            productId: product.id,
            available: currentQty,
            adjustment: qtyDifference
          })
        }
      }
    }

    return result.changes > 0
  })

  return tx()
}

export function deleteConsumption(id) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Get consumption record before deletion
    const consumption = db.prepare('SELECT * FROM consumption WHERE id = ?').get(id)
    if (!consumption) return false

    const totalQty = consumption.damage_qty + consumption.consumed_qty

    // Delete consumption record
    const result = db.prepare('DELETE FROM consumption WHERE id = ?').run(id)

    if (result.changes > 0 && totalQty > 0) {
      // Find product and restore stock
      const product = db
        .prepare('SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))')
        .get(consumption.item_name)
      if (product) {
        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(product.id)
        const currentQty = stock?.quantity || 0

        // Restore stock quantity
        const newStockQty = roundQty(currentQty + totalQty)
        db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
          newStockQty,
          nowIso(),
          product.id
        )

        // Create stock movement for the restoration
        db.prepare(
          'INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          product.id,
          'consumption_restoration',
          totalQty,
          stock?.avg_cost || 0,
          totalQty * (stock?.avg_cost || 0),
          'consumption',
          id,
          nowIso()
        )

        console.log('DEBUG - Stock restored for consumption deletion:', {
          productId: product.id,
          previousQty: currentQty,
          restoredQty: totalQty,
          newQty: newStockQty
        })
      }

      // Also restore MT items table if this is an empty carton item
      let mtItem = null
      if (consumption.mt_item_id) {
        mtItem = db.prepare('SELECT * FROM mt_items WHERE id = ?').get(consumption.mt_item_id)
      }
      if (!mtItem) {
        mtItem = db
          .prepare(
            "SELECT * FROM mt_items WHERE LOWER(TRIM(item_name)) = LOWER(TRIM(?)) ORDER BY created_at DESC LIMIT 1"
          )
          .get(consumption.item_name)
      }
      if (mtItem) {
        const newMTQuantity = roundQty((mtItem.quantity || 0) + totalQty)
        db.prepare('UPDATE mt_items SET quantity = ? WHERE id = ?').run(newMTQuantity, mtItem.id)
        console.log('DEBUG - MT item restored for consumption deletion:', {
          mtItemId: mtItem.id,
          itemName: mtItem.item_name,
          previousQty: mtItem.quantity,
          restoredQty: totalQty,
          newQty: newMTQuantity
        })
      }
    }

    console.log('DEBUG - Consumption deleted:', { id, changes: result.changes, totalQty })
    return result.changes > 0
  })

  return tx()
}

// MT ITEMS DATABASE FUNCTIONS
export function createMTItem({ serial, itemName, packSize, quantity, rate, date }) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const mtDate = date || nowIso()

    // Create MT item record
    const result = db
      .prepare(
        `
        INSERT INTO mt_items (serial, item_name, pack_size, quantity, rate, date, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(serial, itemName, packSize, quantity, rate, mtDate, createdAt)

    console.log('DEBUG - MT Item created:', {
      id: result.lastInsertRowid,
      serial,
      itemName,
      packSize,
      quantity,
      rate,
      date: mtDate
    })

    return result.lastInsertRowid
  })

  return tx()
}

export function getMTItems() {
  const db = getDb()
  return db
    .prepare(
      `
      SELECT * FROM mt_items 
      ORDER BY date DESC, created_at DESC
    `
    )
    .all()
}

export function deleteMTItem(id) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Get the MT item to be deleted
    const mtItem = db.prepare('SELECT * FROM mt_items WHERE id = ?').get(id)
    if (!mtItem) return false

    // Delete MT item
    const result = db.prepare('DELETE FROM mt_items WHERE id = ?').run(id)

    console.log('DEBUG - MT Item deleted:', { id, changes: result.changes })
    return result.changes > 0
  })

  return tx()
}

export function updateMTItem({ id, serial, itemName, packSize, quantity, rate, date }) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Get the original MT item
    const original = db.prepare('SELECT * FROM mt_items WHERE id = ?').get(id)
    if (!original) return false

    // Update MT item
    const result = db
      .prepare(
        'UPDATE mt_items SET serial = ?, item_name = ?, pack_size = ?, quantity = ?, rate = ?, date = ? WHERE id = ?'
      )
      .run(serial, itemName, packSize, quantity, rate, date, id)

    console.log('DEBUG - MT item updated:', {
      id,
      serial,
      itemName,
      packSize,
      quantity,
      rate,
      date
    })
    return result.changes > 0
  })

  return tx()
}

export function initDb() {
  const db = getDb()
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      unit TEXT NOT NULL,
      category_id INTEGER,
      pack_size TEXT DEFAULT '',
      pack_quantity REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock (
      product_id INTEGER PRIMARY KEY,
      quantity REAL NOT NULL DEFAULT 0,
      avg_cost REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      quantity REAL NOT NULL,
      rate REAL NOT NULL,
      total REAL NOT NULL,
      reference_type TEXT,
      reference_id INTEGER,
      created_at TEXT NOT NULL,
      description TEXT,
      FOREIGN KEY(product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS consumption (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_code TEXT NOT NULL,
      item_name TEXT NOT NULL,
      damage_qty REAL DEFAULT 0,
      consumed_qty REAL NOT NULL,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      mt_item_id INTEGER
    );

    -- Add description column if it doesn't exist (for existing databases)
    CREATE TABLE IF NOT EXISTS stock_movements_temp (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      quantity REAL NOT NULL,
      rate REAL NOT NULL,
      total REAL NOT NULL,
      reference_type TEXT,
      reference_id INTEGER,
      created_at TEXT NOT NULL,
      description TEXT DEFAULT '',
      FOREIGN KEY(product_id) REFERENCES products(id)
    );
    
    INSERT OR IGNORE INTO stock_movements_temp SELECT 
      id, product_id, type, quantity, rate, total, reference_type, reference_id, created_at, 
      '' 
      FROM stock_movements;
      
    DROP TABLE IF EXISTS stock_movements;
    ALTER TABLE stock_movements_temp RENAME TO stock_movements;

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      address TEXT,
      phone TEXT,
      opening_balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      address TEXT,
      phone TEXT,
      opening_balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER,
      total_amount REAL NOT NULL DEFAULT 0,
      type TEXT,
      payment_status TEXT,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(supplier_id) REFERENCES suppliers(id)
    );

    CREATE TABLE IF NOT EXISTS purchase_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      rate REAL NOT NULL,
      total REAL NOT NULL,
      FOREIGN KEY(purchase_id) REFERENCES purchases(id),
      FOREIGN KEY(product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER,
      total_amount REAL NOT NULL DEFAULT 0,
      type TEXT,
      extra_charges REAL NOT NULL DEFAULT 0,
      discount_percent REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      final_total REAL NOT NULL DEFAULT 0,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      rate REAL NOT NULL,
      total REAL NOT NULL,
      FOREIGN KEY(sale_id) REFERENCES sales(id),
      FOREIGN KEY(product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS chart_of_accounts (
      account_code TEXT PRIMARY KEY,
      account_name TEXT NOT NULL,
      account_type TEXT NOT NULL,
      level INTEGER NOT NULL,
      category_code TEXT,
      balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_code TEXT NOT NULL,
      date TEXT NOT NULL,
      reference_type TEXT,
      reference_id INTEGER,
      debit REAL NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0,
      description TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(account_code) REFERENCES chart_of_accounts(account_code)
    );

    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      reference_type TEXT,
      reference_id INTEGER,
      module TEXT,
      description TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS journal_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      journal_id INTEGER NOT NULL,
      account_code TEXT NOT NULL,
      debit REAL NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0,
      description TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(journal_id) REFERENCES journal_entries(id),
      FOREIGN KEY(account_code) REFERENCES chart_of_accounts(account_code)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      category TEXT NOT NULL,
      reference_type TEXT,
      reference_id INTEGER,
      amount REAL NOT NULL,
      method TEXT,
      description TEXT,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT,
      salary REAL NOT NULL DEFAULT 0,
      opening_balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      serial TEXT NOT NULL UNIQUE,
      item_name TEXT NOT NULL,
      pack_size TEXT,
      quantity REAL NOT NULL DEFAULT 0,
      rate REAL NOT NULL DEFAULT 0,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS production (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_id INTEGER NOT NULL,
      finished_id INTEGER NOT NULL,
      consume_qty REAL NOT NULL,
      output_qty REAL NOT NULL,
      output_unit TEXT,
      output_rate REAL,
      date TEXT NOT NULL,
      extra_weight REAL DEFAULT 0,
      is_wastage BOOLEAN DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(raw_id) REFERENCES products(id),
      FOREIGN KEY(finished_id) REFERENCES products(id)
    );
  `)

  ensureColumns()
  ensureCoreAccounts()
  backfillJournalFromLedger()
  return true
}

function ensureColumns() {
  const db = getDb()
  ensureColumn(db, 'products', 'pack_size', 'TEXT DEFAULT ""')
  ensureColumn(db, 'products', 'pack_quantity', 'REAL NOT NULL DEFAULT 0')
  ensureColumn(db, 'mt_items', 'rate', 'REAL NOT NULL DEFAULT 0')
  ensureColumn(db, 'consumption', 'mt_item_id', 'INTEGER')
  ensureColumn(db, 'purchases', 'type', 'TEXT')
  ensureColumn(db, 'purchases', 'payment_status', 'TEXT')
  ensureColumn(db, 'sales', 'type', 'TEXT')
  ensureColumn(db, 'sales', 'payment_status', 'TEXT')
  ensureColumn(db, 'stock_movements', 'description', 'TEXT DEFAULT ""')
}

function ensureColumn(db, table, column, definition) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all()
  if (existing.some((col) => col.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function ensureCoreAccounts() {
  const db = getDb()
  const createdAt = nowIso()
  const insert = db.prepare(`
    INSERT OR IGNORE INTO chart_of_accounts
    (account_code, account_name, account_type, level, category_code, balance, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?)
  `)
  const accounts = [
    ['A-001', 'Inventory', 'assets', 3, 'Current Assets'],
    ['A-004', 'Raw Inventory', 'assets', 3, 'Current Assets'],
    ['A-005', 'Finished Goods Inventory', 'assets', 3, 'Current Assets'],
    ['A-006', 'Packing Inventory', 'assets', 3, 'Current Assets'],
    ['A-002', 'Receivables', 'assets', 3, 'Current Assets'],
    ['A-003', 'Cash', 'assets', 3, 'Current Assets'],
    ['L-001', 'Payables', 'liabilities', 3, 'Short Term Liabilities'],
    ['L-002', 'Wages Payable', 'liabilities', 3, 'Short Term Liabilities'],
    ['A-007', 'Employee Advances', 'assets', 3, 'Current Assets'],
    ['R-001', 'Sale', 'revenue', 3, 'Sales'],
    ['R-002', 'Other Income', 'revenue', 3, 'Other Income'],
    ['R-003', 'Sales Return', 'revenue', 3, 'Sales'],
    ['E-003', 'Purchase Return', 'expenses', 3, 'Operative Expenses'],
    ['C-001', 'Opening Equity', 'capital', 3, 'Owner Equity'],
    ['E-001', 'COGS', 'expenses', 3, 'Operative Expenses'],
    ['E-002', 'Expenses', 'expenses', 3, 'Operative Expenses']
  ]
  accounts.forEach((acc) => insert.run([...acc, createdAt]))
}

function backfillJournalFromLedger() {
  const db = getDb()
  const journalLineCount = db.prepare('SELECT COUNT(*) AS count FROM journal_lines').get()
  if (journalLineCount?.count > 0) return
  const ledgerRows = db
    .prepare(
      `SELECT account_code, date, reference_type, reference_id, debit, credit, description
       FROM ledger_entries
       ORDER BY date, id`
    )
    .all()
  if (!ledgerRows.length) return
  const createdAt = nowIso()
  const insertEntry = db.prepare(
    'INSERT INTO journal_entries (date, reference_type, reference_id, module, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  const insertLine = db.prepare(
    'INSERT INTO journal_lines (journal_id, account_code, debit, credit, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  let currentKey = null
  let currentJournalId = null
  ledgerRows.forEach((row) => {
    const key = `${row.date}|${row.reference_type || ''}|${row.reference_id || ''}`
    if (key !== currentKey) {
      currentKey = key
      const entry = insertEntry.run(
        row.date,
        row.reference_type || null,
        row.reference_id || null,
        row.reference_type || 'migrated',
        row.reference_type || 'Migrated entry',
        createdAt
      )
      currentJournalId = entry.lastInsertRowid
    }
    insertLine.run(
      currentJournalId,
      row.account_code,
      Number(row.debit || 0),
      Number(row.credit || 0),
      row.description || null,
      createdAt
    )
  })
}

function inventoryAccountForCategory(categoryId) {
  if (categoryId === 2) return 'A-005'
  if (categoryId === 3) return 'A-006'
  return 'A-004'
}

function getAccount(code) {
  const db = getDb()
  return db.prepare('SELECT * FROM chart_of_accounts WHERE account_code = ?').get(code)
}

function updateAccountBalance(accountCode, debit, credit) {
  const db = getDb()
  const account = getAccount(accountCode)
  if (!account) return
  const type = account.account_type
  const delta = type === 'assets' || type === 'expenses' ? debit - credit : credit - debit
  const nextBalance = (account.balance || 0) + delta
  db.prepare('UPDATE chart_of_accounts SET balance = ?, updated_at = ? WHERE account_code = ?').run(
    nextBalance,
    nowIso(),
    accountCode
  )
}

function addLedgerEntry({
  accountCode,
  date,
  referenceType,
  referenceId,
  debit,
  credit,
  description
}) {
  const db = getDb()
  const createdAt = nowIso()
  db.prepare(
    'INSERT INTO ledger_entries (account_code, date, reference_type, reference_id, debit, credit, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    accountCode,
    date,
    referenceType || null,
    referenceId || null,
    debit,
    credit,
    description || null,
    createdAt
  )
  updateAccountBalance(accountCode, debit, credit)
}

export function createPayment({
  type,
  category,
  referenceType,
  referenceId,
  amount,
  method,
  description,
  date
}) {
  const db = getDb()
  const paymentDate = date || nowIso()
  if (!amount || amount <= 0) {
    throw new Error('Payment amount must be greater than 0')
  }

  const tx = db.transaction(() => {
    // Insert into payments table first
    const paymentResult = db
      .prepare(
        'INSERT INTO payments (type, category, reference_type, reference_id, amount, method, description, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        type || 'payment',
        category,
        referenceType || null,
        referenceId || null,
        amount,
        method || null,
        description || null,
        paymentDate,
        nowIso()
      )

    const paymentId = paymentResult.lastInsertRowid

    // Update party balance (customers/suppliers) so UI reflects receipts/payments.
    // opening_balance is used as current balance across the app.
    if (referenceType === 'customer' && referenceId) {
      const row = db.prepare('SELECT opening_balance FROM customers WHERE id = ?').get(referenceId)
      const current = Number(row?.opening_balance || 0)
      const delta = type === 'receipt' ? -Number(amount) : type === 'payment' ? Number(amount) : 0
      db.prepare('UPDATE customers SET opening_balance = ? WHERE id = ?').run(current + delta, referenceId)
    }
    if (referenceType === 'supplier' && referenceId) {
      const row = db.prepare('SELECT opening_balance FROM suppliers WHERE id = ?').get(referenceId)
      const current = Number(row?.opening_balance || 0)
      const delta = type === 'payment' ? -Number(amount) : type === 'receipt' ? Number(amount) : 0
      db.prepare('UPDATE suppliers SET opening_balance = ? WHERE id = ?').run(current + delta, referenceId)
    }
    if (referenceType === 'employee' && referenceId) {
      const row = db.prepare('SELECT opening_balance FROM employees WHERE id = ?').get(referenceId)
      const current = Number(row?.opening_balance || 0)
      let delta = 0
      if (category === 'employee' && type === 'payment') {
        delta = -Number(amount)
      }
      db.prepare('UPDATE employees SET opening_balance = ? WHERE id = ?').run(current + delta, referenceId)
    }

    // Create journal entry for accounting
    let lines = []
    if (category === 'supplier') {
      lines.push({
        accountCode: 'A-002', // Suppliers Account
        debit: amount,
        credit: 0,
        description: description || 'Supplier payment'
      })
    } else if (category === 'customer') {
      lines.push({
        accountCode: 'A-001', // Customers Account
        debit: 0,
        credit: amount,
        description: description || 'Customer payment'
      })
    } else if (category === 'employee') {
      // Employee payments/advances
      if (type === 'payment') {
        lines.push({
          accountCode: 'L-002', // Wages Payable (reduce liability when paying)
          debit: amount,
          credit: 0,
          description: description || 'Wages payable settlement'
        })
        lines.push({
          accountCode: 'A-003', // Cash
          debit: 0,
          credit: amount,
          description: description || 'Cash paid to employee'
        })
      } else {
        // receipt / recovery from employee
        lines.push({
          accountCode: 'A-003', // Cash
          debit: amount,
          credit: 0,
          description: description || 'Cash received from employee'
        })
        lines.push({
          accountCode: 'A-007', // Employee Advances (reduce asset on recovery)
          debit: 0,
          credit: amount,
          description: description || 'Employee advance recovery'
        })
      }
    } else if (category === 'employee_advance') {
      if (type === 'payment') {
        lines.push({
          accountCode: 'A-007', // Employee Advances (advance given)
          debit: amount,
          credit: 0,
          description: description || 'Employee advance'
        })
        lines.push({
          accountCode: 'A-003', // Cash
          debit: 0,
          credit: amount,
          description: description || 'Cash paid to employee (advance)'
        })
      } else {
        lines.push({
          accountCode: 'A-003', // Cash
          debit: amount,
          credit: 0,
          description: description || 'Cash received from employee'
        })
        lines.push({
          accountCode: 'A-007', // Employee Advances (recovery)
          debit: 0,
          credit: amount,
          description: description || 'Employee advance recovery'
        })
      }
    } else if (category === 'expense') {
      lines.push({
        accountCode: 'A-003', // Cash Account
        debit: amount,
        credit: 0,
        description: description || 'Cash expense'
      })
    } else if (category === 'income') {
      lines.push({
        accountCode: 'A-004', // Income Account
        debit: 0,
        credit: amount,
        description: description || 'Other income'
      })
    }

    // Create journal entry
    const createdAt = nowIso()
    const entry = db
      .prepare(
        'INSERT INTO journal_entries (date, reference_type, reference_id, module, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(paymentDate, 'payment', paymentId, 'payment', description || null, createdAt)
    const journalId = entry.lastInsertRowid

    // Create journal lines
    const insertLine = db.prepare(
      'INSERT INTO journal_lines (journal_id, account_code, debit, credit, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    lines.forEach((line) => {
      const debit = Number(line.debit || 0)
      const credit = Number(line.credit || 0)
      const lineDesc = line.description || description || null
      insertLine.run(journalId, line.accountCode, debit, credit, lineDesc, createdAt)
      // Update ledger
      addLedgerEntry({
        accountCode: line.accountCode,
        date: paymentDate,
        referenceType: 'payment',
        referenceId: paymentId,
        debit,
        credit,
        description: lineDesc
      })
    })

    console.log('DEBUG - Payment created:', {
      paymentId,
      type,
      category,
      amount,
      method,
      referenceType,
      referenceId,
      journalId
    })

    return { paymentId, journalId }
  })
  return tx()
}

/**
 * Runs a SQL query.
 *
 * @param {string} sql - SQL query.
 * @param {Array} params - Query parameters.
 * @returns {Object} Query result.
 */
export function run(sql, params = []) {
  const db = getDb()
  return db.prepare(sql).run(params)
}

/**
 * Gets a single row from a SQL query.
 *
 * @param {string} sql - SQL query.
 * @param {Array} params - Query parameters.
 * @returns {Object} Query result.
 */
export function get(sql, params = []) {
  const db = getDb()
  return db.prepare(sql).get(params)
}

export function query(sql, params = []) {
  const db = getDb()
  return db.prepare(sql).all(params)
}

export function createProduct({ name, unit, categoryId, packSize = '', packQuantity = 0 }) {
  const db = getDb()
  const createdAt = nowIso()
  const trimmedName = String(name || '').trim()
  const trimmedUnit = String(unit || '').trim()

  const existing = db.prepare('SELECT id FROM products WHERE name = ?').get(trimmedName)
  if (existing?.id) {
    db.prepare('UPDATE products SET unit = ?, category_id = ?, pack_size = ?, pack_quantity = ? WHERE id = ?').run(
      trimmedUnit,
      categoryId ?? null,
      packSize || '',
      packQuantity || 0,
      existing.id
    )
    db.prepare(
      'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
    ).run(existing.id, createdAt)
    return existing.id
  }
  const result = db
    .prepare(
      'INSERT INTO products (name, unit, category_id, pack_size, pack_quantity, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      trimmedName,
      trimmedUnit,
      categoryId ?? null,
      packSize || '',
      packQuantity || 0,
      createdAt
    )
  db.prepare(
    'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
  ).run(result.lastInsertRowid, createdAt)
  return result.lastInsertRowid
}

export function listProducts() {
  return query('SELECT * FROM products ORDER BY name')
}

export function getProducts() {
  return query('SELECT * FROM products ORDER BY name')
}

export function createSupplier({ name, address, phone, openingBalance }) {
  const db = getDb()
  const createdAt = nowIso()
  const result = db
    .prepare(
      'INSERT INTO suppliers (name, address, phone, opening_balance, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      name?.trim() || null,
      address?.trim() || null,
      phone?.trim() || null,
      openingBalance || 0,
      createdAt
    )
  return result.lastInsertRowid
}

export function listSuppliers() {
  return query('SELECT * FROM suppliers ORDER BY name')
}

export function createCustomer({ name, address, phone, openingBalance }) {
  const db = getDb()
  const createdAt = nowIso()
  const result = db
    .prepare(
      'INSERT INTO customers (name, address, phone, opening_balance, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      name?.trim() || null,
      address?.trim() || null,
      phone?.trim() || null,
      openingBalance || 0,
      createdAt
    )
  return result.lastInsertRowid
}

export function listCustomers() {
  return query('SELECT * FROM customers ORDER BY name')
}

export function getCustomers() {
  return query('SELECT * FROM customers ORDER BY name')
}

export function updateProduct(id, name, unit, categoryId, packSize = '', packQuantity = 0) {
  const db = getDb()
  return db
    .prepare(
      'UPDATE products SET name = ?, unit = ?, category_id = ?, pack_size = ?, pack_quantity = ? WHERE id = ?'
    )
    .run(
      name.trim(),
      unit.trim(),
      categoryId ?? null,
      packSize || '',
      packQuantity || 0,
      id
    )
}

export function deleteProduct(id) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Check for related records
    const movementCount = db
      .prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id = ?')
      .get(id)
    const purchaseCount = db
      .prepare('SELECT COUNT(*) AS count FROM purchase_items WHERE product_id = ?')
      .get(id)
    const saleCount = db
      .prepare('SELECT COUNT(*) AS count FROM sale_items WHERE product_id = ?')
      .get(id)
    const consumptionCount = db
      .prepare('SELECT COUNT(*) AS count FROM consumption WHERE product_id = ?')
      .get(id)
    const productionRawCount = db
      .prepare('SELECT COUNT(*) AS count FROM production WHERE raw_id = ?')
      .get(id)
    const productionFinishedCount = db
      .prepare('SELECT COUNT(*) AS count FROM production WHERE finished_id = ?')
      .get(id)

    const hasRefs =
      (movementCount?.count || 0) > 0 ||
      (purchaseCount?.count || 0) > 0 ||
      (saleCount?.count || 0) > 0 ||
      (consumptionCount?.count || 0) > 0 ||
      (productionRawCount?.count || 0) > 0 ||
      (productionFinishedCount?.count || 0) > 0

    if (hasRefs) {
      // Delete related records first
      db.prepare('DELETE FROM production WHERE raw_id = ? OR finished_id = ?').run(id, id)
      db.prepare('DELETE FROM consumption WHERE product_id = ?').run(id)
      db.prepare('DELETE FROM sale_items WHERE product_id = ?').run(id)
      db.prepare('DELETE FROM purchase_items WHERE product_id = ?').run(id)
      db.prepare('DELETE FROM stock_movements WHERE product_id = ?').run(id)
    }

    // Delete stock record
    db.prepare('DELETE FROM stock WHERE product_id = ?').run(id)

    // Delete the product
    const result = db.prepare('DELETE FROM products WHERE id = ?').run(id)

    return {
      success: result.changes > 0,
      hadReferences: hasRefs,
      deletedRecords: {
        movements: movementCount?.count || 0,
        purchases: purchaseCount?.count || 0,
        sales: saleCount?.count || 0,
        consumption: consumptionCount?.count || 0,
        production: (productionRawCount?.count || 0) + (productionFinishedCount?.count || 0)
      }
    }
  })

  return tx()
}

export function getSuppliers() {
  return query('SELECT * FROM suppliers ORDER BY name')
}

export function updateSupplier(id, name, address, phone) {
  const db = getDb()
  return db
    .prepare('UPDATE suppliers SET name = ?, address = ?, phone = ? WHERE id = ?')
    .run(name?.trim(), address?.trim(), phone?.trim(), id)
}

export function deleteSupplier(id) {
  const db = getDb()
  return db.prepare('DELETE FROM suppliers WHERE id = ?').run(id)
}

export function getEmployees() {
  return query('SELECT * FROM employees ORDER BY name')
}

export function updateEmployee(id, name, address, salary) {
  const db = getDb()
  return db
    .prepare('UPDATE employees SET name = ?, address = ?, salary = ? WHERE id = ?')
    .run(name?.trim(), address?.trim(), Number(salary || 0), id)
}

export function deleteEmployee(id) {
  const db = getDb()
  return db.prepare('DELETE FROM employees WHERE id = ?').run(id)
}

export function getPurchases() {
  const db = getDb()
  return db
    .prepare(
      `
      SELECT p.*, s.name AS supplier_name
      FROM purchases p
      LEFT JOIN suppliers s ON p.supplier_id = s.id
      ORDER BY p.date DESC, p.id DESC
    `
    )
    .all()
}

export function updatePurchase(id, supplierId, date) {
  const db = getDb()
  return db
    .prepare('UPDATE purchases SET supplier_id = ?, date = ? WHERE id = ?')
    .run(supplierId, date, id)
}

export function deletePurchase(id) {
  const db = getDb()
  const tx = db.transaction(() => {
    const purchase = db.prepare('SELECT * FROM purchases WHERE id = ?').get(id)
    if (!purchase) return false

    // Reverse stock effects based on original purchase type
    const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id = ?').all(id)
    const createdAt = nowIso()
    const isReturn = purchase.type === 'return'

    items.forEach((it) => {
      const productId = it.product_id
      const qty = Number(it.qty || 0)
      const rate = Number(it.rate || 0)
      if (!productId || !qty) return

      // Ensure stock row exists
      db.prepare(
        'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
      ).run(productId, createdAt)

      const stock = db.prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?').get(productId)
      const currentQty = Number(stock?.quantity || 0)
      const currentAvg = Number(stock?.avg_cost || 0)

      if (isReturn) {
        // Purchase return originally removed stock; deletion should add it back
        const addQty = qty
        const addRate = rate || currentAvg || 0
        const next = recalcWeightedAvg(currentQty, currentAvg, addQty, addRate)
        db.prepare('UPDATE stock SET quantity = ?, avg_cost = ?, updated_at = ? WHERE product_id = ?').run(
          next.quantity,
          next.avgCost,
          createdAt,
          productId
        )
        db.prepare(
          `INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
           VALUES (?, 'purchase_delete_reverse', ?, ?, ?, 'purchase', ?, ?)`
        ).run(productId, addQty, addRate, addQty * addRate, id, createdAt)
      } else {
        // Regular purchase originally added stock; deletion should remove it (but not below zero)
        const removeQty = Math.min(currentQty, qty)
        const newQty = Math.max(0, currentQty - qty)
        // Keep avg_cost as-is (can't safely recompute without full history)
        db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
          newQty,
          createdAt,
          productId
        )
        db.prepare(
          `INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
           VALUES (?, 'purchase_delete_reverse', ?, ?, ?, 'purchase', ?, ?)`
        ).run(productId, -removeQty, currentAvg, -removeQty * currentAvg, id, createdAt)
      }
    })

    // Delete associated journal entries + lines
    const journalEntries = db
      .prepare('SELECT id FROM journal_entries WHERE reference_type = ? AND reference_id = ?')
      .all('purchase', id)
    journalEntries.forEach((entry) => {
      db.prepare('DELETE FROM journal_lines WHERE journal_id = ?').run(entry.id)
      db.prepare('DELETE FROM journal_entries WHERE id = ?').run(entry.id)
    })

    // Delete associated ledger entries (also updates account balances)
    // NOTE: balances are maintained by addLedgerEntry(); existing codebase doesn't have a safe reverse routine,
    // but deleting ledger rows is consistent with how deletePayment is implemented.
    db.prepare('DELETE FROM ledger_entries WHERE reference_type = ? AND reference_id = ?').run('purchase', id)

    // Delete purchase items then purchase
    db.prepare('DELETE FROM purchase_items WHERE purchase_id = ?').run(id)
    const result = db.prepare('DELETE FROM purchases WHERE id = ?').run(id)
    return result.changes > 0
  })

  return tx()
}

export function getSales() {
  const db = getDb()
  return db
    .prepare(
      `
    SELECT s.*, c.name AS customer_name
    FROM sales s
    LEFT JOIN customers c ON s.customer_id = c.id
    ORDER BY s.date DESC, s.id DESC
  `
    )
    .all()
}

export function updateSale(id, customerId, date) {
  const db = getDb()
  return db
    .prepare('UPDATE sales SET customer_id = ?, date = ? WHERE id = ?')
    .run(customerId, date, id)
}

export function deleteSale(id) {
  const db = getDb()
  return db.prepare('DELETE FROM sales WHERE id = ?').run(id)
}

export function getPayments() {
  const db = getDb()
  return db
    .prepare(
      `
    SELECT p.*,
      c.name AS customer_name,
      s.name AS supplier_name
    FROM payments p
    LEFT JOIN customers c ON p.reference_type = 'customer' AND c.id = p.reference_id
    LEFT JOIN suppliers s ON p.reference_type = 'supplier' AND s.id = p.reference_id
    ORDER BY p.date DESC, p.created_at DESC
  `
    )
    .all()
}

export function deletePayment(id) {
  const db = getDb()
  const tx = db.transaction(() => {
    // Get payment details before deletion
    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(id)
    if (!payment) return false

    // Reverse party balance effect (customers/suppliers)
    try {
      if (payment.reference_type === 'customer' && payment.reference_id) {
        const row = db
          .prepare('SELECT opening_balance FROM customers WHERE id = ?')
          .get(payment.reference_id)
        const current = Number(row?.opening_balance || 0)
        const amt = Number(payment.amount || 0)
        const delta = payment.type === 'receipt' ? Number(amt) : payment.type === 'payment' ? -Number(amt) : 0
        db.prepare('UPDATE customers SET opening_balance = ? WHERE id = ?').run(
          current + delta,
          payment.reference_id
        )
      }
      if (payment.reference_type === 'supplier' && payment.reference_id) {
        const row = db
          .prepare('SELECT opening_balance FROM suppliers WHERE id = ?')
          .get(payment.reference_id)
        const current = Number(row?.opening_balance || 0)
        const amt = Number(payment.amount || 0)
        const delta = payment.type === 'payment' ? Number(amt) : payment.type === 'receipt' ? -Number(amt) : 0
        db.prepare('UPDATE suppliers SET opening_balance = ? WHERE id = ?').run(
          current + delta,
          payment.reference_id
        )
      }
      if (payment.reference_type === 'employee' && payment.reference_id) {
        const row = db
          .prepare('SELECT opening_balance FROM employees WHERE id = ?')
          .get(payment.reference_id)
        const current = Number(row?.opening_balance || 0)
        const amt = Number(payment.amount || 0)
        // Reverse effect applied during creation: only payments affected payable
        const delta = payment.type === 'payment' ? Number(amt) : 0
        db.prepare('UPDATE employees SET opening_balance = ? WHERE id = ?').run(
          current + delta,
          payment.reference_id
        )
      }
    } catch (e) {
      console.error('DEBUG - Failed reversing party balance on payment deletion:', e)
    }

    // Find associated journal entries
    const journalEntries = db
      .prepare('SELECT id FROM journal_entries WHERE reference_type = ? AND reference_id = ?')
      .all('payment', id)

    // Delete journal lines for each journal entry
    journalEntries.forEach((entry) => {
      db.prepare('DELETE FROM journal_lines WHERE journal_id = ?').run(entry.id)
      // Delete ledger entries
      db.prepare('DELETE FROM ledger_entries WHERE reference_type = ? AND reference_id = ?').run(
        'payment',
        id
      )
    })

    // Delete journal entries
    journalEntries.forEach((entry) => {
      db.prepare('DELETE FROM journal_entries WHERE id = ?').run(entry.id)
    })

    // Delete payment record
    const result = db.prepare('DELETE FROM payments WHERE id = ?').run(id)

    console.log('DEBUG - Payment deleted:', {
      id,
      payment,
      journalEntriesCount: journalEntries.length,
      changes: result.changes
    })

    return result.changes > 0
  })
  return tx()
}

export function getLedgerEntries() {
  const db = getDb()
  return db.prepare('SELECT * FROM ledger_entries ORDER BY date ASC, id ASC').all()
}

export function addStock({ productId, quantity, rate, date }) {
  const db = getDb()
  return db
    .prepare(
      `
      INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, created_at)
      VALUES (?, 'addition', ?, ?, ?, 'manual', ?)
    `
    )
    .run(productId, quantity, rate, quantity * rate, date || nowIso())
}

export function removeStock({ productId, quantity, rate, date }) {
  const db = getDb()
  return db
    .prepare(
      `
      INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, created_at)
      VALUES (?, 'removal', ?, ?, ?, 'manual', ?)
    `
    )
    .run(productId, -quantity, rate, -quantity * rate, date || nowIso())
}

export function getStockMovements({ productId } = {}) {
  if (productId) {
    return query(
      'SELECT * FROM stock_movements WHERE product_id = ? ORDER BY created_at DESC, id DESC',
      [productId]
    )
  }
  return query('SELECT * FROM stock_movements ORDER BY created_at DESC, id DESC')
}

export function updateCustomer(id, name, address, phone) {
  const db = getDb()
  return db
    .prepare('UPDATE customers SET name = ?, address = ?, phone = ? WHERE id = ?')
    .run(name?.trim(), address?.trim(), phone?.trim(), id)
}

export function deleteCustomer(id) {
  const db = getDb()
  return db.prepare('DELETE FROM customers WHERE id = ?').run(id)
}

export function getLedger({ accountCode, from, to }) {
  const params = [accountCode]
  let where = 'WHERE account_code = ?'
  if (from) {
    where += ' AND date >= ?'
    params.push(from)
  }
  if (to) {
    where += ' AND date <= ?'
    params.push(to)
  }
  return query(`SELECT * FROM ledger_entries ${where} ORDER BY date ASC, id ASC`, params)
}

export function createEmployee({ name, address, salary, openingBalance }) {
  const db = getDb()
  const createdAt = nowIso()
  const result = db
    .prepare(
      'INSERT INTO employees (name, address, salary, opening_balance, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      name?.trim() || null,
      address?.trim() || null,
      Number(salary || 0),
      openingBalance || 0,
      createdAt
    )
  return result.lastInsertRowid
}

export function listEmployees() {
  return query('SELECT * FROM employees ORDER BY name')
}

export function getStock() {
  return query(`
    SELECT p.id, p.name, p.unit, p.category_id, s.quantity, s.avg_cost,
           (s.quantity * s.avg_cost) AS stock_value
    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id
    ORDER BY p.name
  `)
}

function recalcWeightedAvg(oldQty, oldAvg, addQty, addRate) {
  const newQty = oldQty + addQty
  if (newQty <= 0) return { quantity: newQty, avgCost: 0 }
  const newAvg = (oldQty * oldAvg + addQty * addRate) / newQty
  return { quantity: newQty, avgCost: newAvg }
}

function roundQty(qty) {
  const n = Number(qty) || 0
  const r = Math.round(n * 1e6) / 1e6
  return Math.abs(r) < 1e-9 ? 0 : r
}

export function createPurchase({ supplierId, date, items, type, paymentStatus }) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const purchaseDate = date || createdAt
    const purchaseResult = db
      .prepare(
        'INSERT INTO purchases (supplier_id, total_amount, type, payment_status, date, created_at) VALUES (?, 0, ?, ?, ?, ?)'
      )
      .run(supplierId ?? null, type ?? null, paymentStatus ?? null, purchaseDate, createdAt)
    const purchaseId = purchaseResult.lastInsertRowid
    let totalAmount = 0
    const totalsByAccount = {}

    items.forEach((item) => {
      const qty = Number(item.qty)
      const rate = Number(item.rate)
      if (!qty || qty <= 0 || !rate || rate <= 0) {
        throw new Error('Invalid purchase item')
      }
      const total = qty * rate
      const product = db
        .prepare('SELECT category_id FROM products WHERE id = ?')
        .get(item.productId)
      const accountCode = inventoryAccountForCategory(product?.category_id ?? 1)
      totalsByAccount[accountCode] = (totalsByAccount[accountCode] || 0) + total
      totalAmount += total
      db.prepare(
        `
        INSERT INTO purchase_items (purchase_id, product_id, qty, rate, total)
        VALUES (?, ?, ?, ?, ?)
      `
      ).run(purchaseId, item.productId, qty, rate, total)

      // Handle stock differently for returns vs regular purchases
      if (type === 'return') {
        // Purchase Return - Remove stock
        db.prepare(
          `
          INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
          VALUES (?, 'purchase_return', ?, ?, ?, 'purchase', ?, ?)
        `
        ).run(item.productId, -qty, rate, -total, purchaseId, createdAt)

        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(item.productId)
        const currentQty = stock?.quantity ?? 0
        const currentAvg = stock?.avg_cost ?? 0

        // Ensure we don't go below zero stock
        const actualQty = Math.max(0, currentQty - qty)

        // Recalculate average cost after removal
        let newAvg = currentAvg
        if (actualQty > 0) {
          const totalValueBefore = currentQty * currentAvg
          const totalValueAfter = totalValueBefore - total
          newAvg = totalValueAfter / actualQty
        } else {
          newAvg = 0
        }

        db.prepare(
          'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
        ).run(item.productId, createdAt)
        db.prepare(
          'UPDATE stock SET quantity = ?, avg_cost = ?, updated_at = ? WHERE product_id = ?'
        ).run(actualQty, newAvg, createdAt, item.productId)
      } else {
        // Regular Purchase - Add stock
        db.prepare(
          `
          INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
          VALUES (?, 'purchase', ?, ?, ?, 'purchase', ?, ?)
        `
        ).run(item.productId, qty, rate, total, purchaseId, createdAt)

        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(item.productId)
        const currentQty = stock?.quantity ?? 0
        const currentAvg = stock?.avg_cost ?? 0
        const next = recalcWeightedAvg(currentQty, currentAvg, qty, rate)
        db.prepare(
          'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
        ).run(item.productId, createdAt)
        db.prepare(
          'UPDATE stock SET quantity = ?, avg_cost = ?, updated_at = ? WHERE product_id = ?'
        ).run(next.quantity, next.avgCost, createdAt, item.productId)
      }
    })

    db.prepare('UPDATE purchases SET total_amount = ? WHERE id = ?').run(totalAmount, purchaseId)

    // Create different journal entries based on type
    let lines
    if (type === 'return') {
      // Purchase Return - Reverse the regular purchase entries
      lines = [
        {
          accountCode: 'L-001',
          debit: totalAmount,
          credit: 0,
          description: 'Reduce payable for return'
        },
        {
          accountCode: 'E-003', // Purchase Return
          debit: 0,
          credit: totalAmount,
          description: 'Purchase return'
        }
      ]
      Object.entries(totalsByAccount).forEach(([accountCode, amount]) => {
        lines.push({
          accountCode,
          debit: 0,
          credit: amount,
          description: 'Inventory out (return)'
        })
      })
    } else if (type === 'cash') {
      // Cash Purchase - Pay immediately, no payable
      lines = Object.entries(totalsByAccount).map(([accountCode, amount]) => ({
        accountCode,
        debit: amount,
        credit: 0,
        description: 'Cash purchase inventory'
      }))
      lines.push({
        accountCode: 'A-003', // Cash Account
        debit: 0,
        credit: totalAmount,
        description: 'Cash paid for purchase'
      })
    } else {
      // Regular Purchase (Credit)
      lines = Object.entries(totalsByAccount).map(([accountCode, amount]) => ({
        accountCode,
        debit: amount,
        credit: 0,
        description: 'Purchase inventory'
      }))
      lines.push({
        accountCode: 'L-001',
        debit: 0,
        credit: totalAmount,
        description: 'Purchase payable'
      })
    }
    createJournalEntry({
      date: purchaseDate,
      referenceType: 'purchase',
      referenceId: purchaseId,
      module: 'purchase',
      description: type === 'return' ? 'Purchase Return' : 'Purchase',
      lines
    })

    return purchaseId
  })

  return tx()
}

export function listPurchases() {
  const purchases = query(`
    SELECT p.*, s.name AS supplier_name,
           CASE 
             WHEN p.type = 'return' THEN 'Purchase Return'
             ELSE 'Purchase'
           END as display_type,
           p.type as original_type
    FROM purchases p
    LEFT JOIN suppliers s ON s.id = p.supplier_id
    ORDER BY p.date DESC, p.id DESC
  `)
  return purchases.map((purchase) => ({
    ...purchase,
    type: purchase.original_type,
    items: query('SELECT * FROM purchase_items WHERE purchase_id = ?', [purchase.id])
  }))
}

export function createSale({
  customerId,
  date,
  items,
  type,
  extraCharges,
  discountPercent,
  discountAmount,
  finalTotal
}) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const saleDate = date || createdAt
    const saleResult = db
      .prepare(
        'INSERT INTO sales (customer_id, total_amount, type, extra_charges, discount_percent, discount_amount, final_total, date, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        customerId ?? null,
        type ?? null,
        extraCharges || 0,
        discountPercent || 0,
        discountAmount || 0,
        finalTotal || 0,
        saleDate,
        createdAt
      )
    const saleId = saleResult.lastInsertRowid
    let totalAmount = 0
    let totalCogs = 0
    const cogsByAccount = {}

    items.forEach((item) => {
      const qty = Number(item.qty)
      const rate = Number(item.rate)
      if (!qty || qty <= 0 || !rate || rate <= 0) {
        throw new Error('Invalid sale item')
      }
      const total = qty * rate
      totalAmount += total

      // Handle stock differently for returns vs regular sales
      if (type === 'return') {
        // Sales Return - Add stock back
        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(item.productId)
        const currentQty = stock?.quantity ?? 0
        const avgCost = stock?.avgCost || rate // Use provided rate if no avg cost

        const cogs = qty * avgCost
        totalCogs += cogs
        const product = db
          .prepare('SELECT category_id FROM products WHERE id = ?')
          .get(item.productId)
        const accountCode = inventoryAccountForCategory(product?.category_id ?? 1)
        cogsByAccount[accountCode] = (cogsByAccount[accountCode] || 0) + cogs

        db.prepare(
          `
          INSERT INTO sale_items (sale_id, product_id, qty, rate, total)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(saleId, item.productId, qty, rate, total)

        // Add stock back for returns
        db.prepare(
          `
          INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
          VALUES (?, 'sale_return', ?, ?, ?, 'sale', ?, ?)
        `
        ).run(item.productId, qty, avgCost, cogs, saleId, createdAt)

        // Update stock quantity (add back)
        db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
          currentQty + qty,
          createdAt,
          item.productId
        )
      } else {
        // Regular Sale - Remove stock
        const stock = db
          .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
          .get(item.productId)
        const currentQty = stock?.quantity ?? 0
        const avgCost = stock?.avg_cost ?? 0
        if (currentQty < qty) {
          throw new Error('Insufficient stock')
        }

        const cogs = qty * avgCost
        totalCogs += cogs
        const product = db
          .prepare('SELECT category_id FROM products WHERE id = ?')
          .get(item.productId)
        const accountCode = inventoryAccountForCategory(product?.category_id ?? 1)
        cogsByAccount[accountCode] = (cogsByAccount[accountCode] || 0) + cogs

        db.prepare(
          `
          INSERT INTO sale_items (sale_id, product_id, qty, rate, total)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(saleId, item.productId, qty, rate, total)

        db.prepare(
          `
          INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
          VALUES (?, 'sale', ?, ?, ?, 'sale', ?, ?)
        `
        ).run(item.productId, -qty, avgCost, -cogs, saleId, createdAt)

        db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
          currentQty - qty,
          createdAt,
          item.productId
        )
      }
    })

    db.prepare('UPDATE sales SET total_amount = ?, final_total = ? WHERE id = ?').run(
      totalAmount,
      finalTotal || totalAmount,
      saleId
    )

    // Create different journal entries based on type
    let lines
    if (type === 'return') {
      // Sales Return - Reverse regular sale entries
      lines = [
        {
          accountCode: 'R-003', // Sales Return
          debit: finalTotal || totalAmount,
          credit: 0,
          description: 'Sales return'
        },
        {
          accountCode: 'A-002',
          debit: 0,
          credit: finalTotal || totalAmount,
          description: 'Reduce receivable for return'
        },
        {
          accountCode: 'E-001',
          debit: 0,
          credit: totalCogs,
          description: 'Reduce COGS for return'
        }
      ]
      Object.entries(cogsByAccount).forEach(([accountCode, amount]) => {
        lines.push({
          accountCode,
          debit: amount,
          credit: 0,
          description: 'Inventory in (return)'
        })
      })
    } else if (type === 'cash') {
      // Cash Sale - Receive payment immediately
      lines = [
        {
          accountCode: 'A-003', // Cash Account
          debit: finalTotal || totalAmount,
          credit: 0,
          description: 'Cash received from sale'
        },
        {
          accountCode: 'R-001',
          debit: 0,
          credit: finalTotal || totalAmount,
          description: 'Cash sales revenue'
        },
        {
          accountCode: 'E-001',
          debit: totalCogs,
          credit: 0,
          description: 'Cost of goods sold'
        }
      ]
      Object.entries(cogsByAccount).forEach(([accountCode, amount]) => {
        lines.push({
          accountCode,
          debit: 0,
          credit: amount,
          description: 'Inventory out (cash sale)'
        })
      })
    } else {
      // Credit Sale (Default)
      lines = [
        {
          accountCode: 'A-002',
          debit: finalTotal || totalAmount,
          credit: 0,
          description: 'Sales receivable'
        },
        {
          accountCode: 'R-001',
          debit: 0,
          credit: finalTotal || totalAmount,
          description: 'Sales revenue'
        },
        {
          accountCode: 'E-001',
          debit: totalCogs,
          credit: 0,
          description: 'Cost of goods sold'
        }
      ]
      Object.entries(cogsByAccount).forEach(([accountCode, amount]) => {
        lines.push({
          accountCode,
          debit: 0,
          credit: amount,
          description: 'Inventory out'
        })
      })
    }
    createJournalEntry({
      date: saleDate,
      referenceType: 'sale',
      referenceId: saleId,
      module: 'sale',
      description: type === 'return' ? 'Sales Return' : 'Sale',
      lines
    })

    return saleId
  })
  return tx()
}

export function createProduction({
  rawId,
  finishedId,
  consumeQty,
  outputQty,
  outputUnit,
  outputRate,
  date,
  extraWeight = 0,
  isWastage = false
}) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const productionDate = date || createdAt

    // Auto-generate date if empty - use today's date
    if (!date) {
      const today = new Date()
      const formattedDate = today.toISOString().split('T')[0]
      console.log('DEBUG - Auto-generated production date:', formattedDate)
    }

    const rawProduct = db.prepare('SELECT id, category_id FROM products WHERE id = ?').get(rawId)
    const finishedProduct = db
      .prepare('SELECT id, category_id FROM products WHERE id = ?')
      .get(finishedId)
    if (!rawProduct || !finishedProduct) {
      throw new Error('Product not found')
    }

    // Ensure categories exist for products
    if (!rawProduct.category_id) {
      db.prepare('UPDATE products SET category_id = 1 WHERE id = ?').run(rawId)
      console.log('DEBUG - Auto-assigned raw material category:', rawId)
    }
    if (!finishedProduct.category_id) {
      db.prepare('UPDATE products SET category_id = 2 WHERE id = ?').run(finishedId)
      console.log('DEBUG - Auto-assigned finished goods category:', finishedId)
    }
    const rawStock = db
      .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
      .get(rawId)
    const rawQty = rawStock?.quantity ?? 0
    const rawAvg = rawStock?.avg_cost ?? 0
    const consume = Number(consumeQty)
    const output = Number(outputQty)
    const unit = outputUnit || 'packets'

    console.log('DEBUG - Production Creation:', {
      consume,
      output,
      unit,
      rawQty,
      consumeQty,
      outputQty,
      outputRate,
      extraWeight,
      isWastage,
      rawProductId: rawId,
      finishedProductId: finishedId
    })

    if (!consume || consume <= 0 || !output || output <= 0) {
      throw new Error('Invalid production quantities')
    }
    if (rawQty < consume) {
      throw new Error(`Insufficient stock: Available ${rawQty}, Required ${consume}`)
    }

    // Adjust consumption based on extra weight
    const actualConsume = consume
    const displayExtraWeight = extraWeight > 0 ? extraWeight : 0

    const totalCost = actualConsume * rawAvg
    const finalOutputRate = outputRate || (output > 0 ? totalCost / output : 0)

    console.log('DEBUG - Dynamic consumption calculation:', {
      totalCost,
      finalOutputRate,
      outputQuantity: output,
      outputUnit: unit,
      rawConsumed: consume,
      rawUnit: 'kg',
      totalWeightConsumed: `${consume} kg`,
      totalItemsProduced: `${output} ${unit}`,
      consumption: `${consume} kg raw material used to make ${output} ${unit} finished goods`,
      ratio: output > 0 ? (consume / output).toFixed(2) : 0,
      remainingRaw: rawQty - consume
    })

    // Create production record first
    const productionResult = db
      .prepare(
        `
      INSERT INTO production (raw_id, finished_id, consume_qty, output_qty, output_unit, output_rate, date, extra_weight, is_wastage, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        rawId,
        finishedId,
        consume,
        output,
        unit,
        finalOutputRate,
        productionDate,
        extraWeight,
        isWastage ? 1 : 0,
        createdAt
      )

    console.log('DEBUG - Production record created:', {
      productionId: productionResult.lastInsertRowid,
      rawId,
      finishedId,
      consume,
      output,
      unit,
      finalOutputRate,
      productionDate,
      extraWeight,
      isWastage
    })

    // Create stock movement for raw material consumption
    db.prepare(
      `
      INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at, description)
      VALUES (?, 'production_raw', ?, ?, ?, 'production', ?, ?, ?)
    `
    ).run(
      rawId,
      -actualConsume,
      rawAvg,
      -totalCost,
      productionResult.lastInsertRowid,
      createdAt,
      `Production: ${output} ${unit} (${isWastage ? 'with wastage' : 'extra material'}: ${displayExtraWeight}kg)`
    )

    // Update raw material stock
    db.prepare('UPDATE stock SET quantity = ?, updated_at = ? WHERE product_id = ?').run(
      roundQty(rawQty - actualConsume),
      createdAt,
      rawId
    )

    // Create stock movement for finished goods production
    const finishMovement = db
      .prepare(
        `
      INSERT INTO stock_movements (product_id, type, quantity, rate, total, reference_type, reference_id, created_at)
      VALUES (?, 'production_finish', ?, ?, ?, 'production', ?, ?)
    `
      )
      .run(
        finishedId,
        output,
        finalOutputRate,
        output * finalOutputRate,
        productionResult.lastInsertRowid,
        createdAt
      )

    console.log('DEBUG - Finished goods movement saved:', {
      output,
      outputRate: finalOutputRate,
      unit,
      finishMovement
    })

    // Update finished goods stock - SIMPLE DIRECT ADDITION
    const fgStock = db
      .prepare('SELECT quantity, avg_cost FROM stock WHERE product_id = ?')
      .get(finishedId)
    const fgQty = fgStock?.quantity ?? 0
    const fgAvg = fgStock?.avg_cost ?? 0

    // Simple addition without complex calculations
    const newQty = fgQty + output
    const newAvg = (fgQty * fgAvg + output * finalOutputRate) / newQty

    db.prepare(
      'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
    ).run(finishedId, createdAt)
    db.prepare(
      'UPDATE stock SET quantity = ?, avg_cost = ?, updated_at = ? WHERE product_id = ?'
    ).run(newQty, newAvg, createdAt, finishedId)

    const rawAccount = inventoryAccountForCategory(rawProduct.category_id ?? 1)
    const fgAccount = inventoryAccountForCategory(finishedProduct.category_id ?? 2)

    createJournalEntry({
      date: productionDate,
      referenceType: 'production',
      referenceId: null,
      module: 'production',
      description: 'Production',
      lines: [
        {
          accountCode: fgAccount,
          debit: totalCost,
          credit: 0,
          description: 'Production output'
        },
        {
          accountCode: rawAccount,
          debit: 0,
          credit: totalCost,
          description: 'Production consumption'
        }
      ]
    })

    return productionResult.lastInsertRowid
  })

  return tx()
}

export function deleteProductionByCreatedAt(createdAt) {
  const db = getDb()
  const tx = db.transaction(() => {
    if (!createdAt) return false
    let where = 'created_at = ?'
    let param = createdAt
    let rows = db
      .prepare(`SELECT product_id FROM stock_movements WHERE reference_type = ? AND ${where}`)
      .all('production', param)
    if (!rows.length) {
      const base = String(createdAt).split('.')[0]
      if (base && base !== createdAt) {
        where = 'created_at LIKE ?'
        param = `${base}%`
        rows = db
          .prepare(`SELECT product_id FROM stock_movements WHERE reference_type = ? AND ${where}`)
          .all('production', param)
      }
    }
    if (!rows.length) {
      const datePart = String(createdAt).split('T')[0]
      if (datePart && datePart.length >= 10) {
        where = 'created_at LIKE ?'
        param = `${datePart}%`
        rows = db
          .prepare(`SELECT product_id FROM stock_movements WHERE reference_type = ? AND ${where}`)
          .all('production', param)
      }
    }
    if (!rows.length) return false
    db.prepare(`DELETE FROM stock_movements WHERE reference_type = ? AND ${where}`).run(
      'production',
      param
    )
    db.prepare(`DELETE FROM ledger_entries WHERE reference_type = ? AND ${where}`).run(
      'production',
      param
    )
    const journalRows = db
      .prepare(`SELECT id FROM journal_entries WHERE reference_type = ? AND ${where}`)
      .all('production', param)
    if (journalRows.length) {
      const ids = journalRows.map((r) => r.id)
      const placeholders = ids.map(() => '?').join(',')
      db.prepare(`DELETE FROM journal_lines WHERE journal_id IN (${placeholders})`).run(...ids)
      db.prepare(`DELETE FROM journal_entries WHERE id IN (${placeholders})`).run(...ids)
    }
    const productIds = Array.from(new Set(rows.map((r) => r.product_id)))
    const updatedAt = nowIso()
    productIds.forEach((productId) => {
      const sums = db
        .prepare(
          'SELECT SUM(quantity) AS qty, SUM(total) AS total FROM stock_movements WHERE product_id = ?'
        )
        .get(productId)
      const qty = Number(sums?.qty || 0)
      const total = Number(sums?.total || 0)
      const avgCost = qty ? total / qty : 0
      db.prepare(
        'INSERT OR IGNORE INTO stock (product_id, quantity, avg_cost, updated_at) VALUES (?, 0, 0, ?)'
      ).run(productId, updatedAt)
      db.prepare(
        'UPDATE stock SET quantity = ?, avg_cost = ?, updated_at = ? WHERE product_id = ?'
      ).run(qty, avgCost, updatedAt, productId)
    })
    return true
  })
  return tx()
}

export function listSales() {
  const sales = query(`
    SELECT s.*, c.name AS customer_name,
           CASE 
             WHEN s.type = 'return' THEN 'Sales Return'
             ELSE 'Sale'
           END as display_type,
           s.type as original_type
    FROM sales s
    LEFT JOIN customers c ON s.customer_id = c.id
    ORDER BY s.date DESC, s.id DESC
  `)
  return sales.map((sale) => ({
    ...sale,
    type: sale.display_type,
    original_type: sale.original_type,
    items: query('SELECT * FROM sale_items WHERE sale_id = ?', [sale.id])
  }))
}

export function listProductions() {
  return query(`
    SELECT p.*, 
           rp.name as raw_product_name,
           fp.name as finished_product_name
    FROM production p
    LEFT JOIN products rp ON p.raw_id = rp.id
    LEFT JOIN products fp ON p.finished_id = fp.id
    ORDER BY p.date DESC, p.id DESC
  `)
}

export function listPayments() {
  return query(`
    SELECT p.*,
      c.name AS customer_name,
      s.name AS supplier_name
    FROM payments p
    LEFT JOIN customers c ON p.reference_type = 'customer' AND c.id = p.reference_id
    LEFT JOIN suppliers s ON p.reference_type = 'supplier' AND s.id = p.reference_id
    ORDER BY p.date DESC, p.id DESC
  `)
}

export function resetDatabase() {
  const db = getDb()
  db.exec(`
    DELETE FROM stock_movements;
    DELETE FROM purchase_items;
    DELETE FROM purchases;
    DELETE FROM sale_items;
    DELETE FROM sales;
    DELETE FROM stock;
    DELETE FROM products;
    DELETE FROM customers;
    DELETE FROM suppliers;
    DELETE FROM payments;
    DELETE FROM ledger_entries;
    DELETE FROM journal_lines;
    DELETE FROM journal_entries;
    DELETE FROM employees;
    DELETE FROM consumption;
    DELETE FROM mt_items;
    `)
  return true
}

export function createJournalEntry({
  date,
  referenceType,
  referenceId,
  module,
  description,
  lines
}) {
  const db = getDb()
  const tx = db.transaction(() => {
    const createdAt = nowIso()
    const entry = db
      .prepare(
        'INSERT INTO journal_entries (date, reference_type, reference_id, module, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        date,
        referenceType || null,
        referenceId || null,
        module || null,
        description || null,
        createdAt
      )
    const journalId = entry.lastInsertRowid
    const insertLine = db.prepare(
      'INSERT INTO journal_lines (journal_id, account_code, debit, credit, description, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    lines.forEach((line) => {
      const debit = Number(line.debit || 0)
      const credit = Number(line.credit || 0)
      const lineDesc = line.description || description || null
      insertLine.run(journalId, line.accountCode, debit, credit, lineDesc, createdAt)
      addLedgerEntry({
        accountCode: line.accountCode,
        date,
        referenceType,
        referenceId,
        debit,
        credit,
        description: lineDesc
      })
    })
    return journalId
  })
  return tx()
}

export function createJournalEntries({ date, description, lines }) {
  const db = getDb()
  const tx = db.transaction(() => {
    createJournalEntry({
      date,
      referenceType: 'journal',
      referenceId: null,
      module: 'journal',
      description: description || 'Journal entry',
      lines
    })
    return true
  })
  return tx()
}

export const inventoryApi = {
  createProduction,
  deleteProductionByCreatedAt,
  listProductions,
  resetDatabase,
  createConsumption,
  getConsumption,
  deleteConsumption,
  createMTItem,
  getMTItems,
  deleteMTItem,
  updateMTItem,
  getProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  getStock,
  addStock,
  removeStock,
  getStockMovements,
  getSuppliers,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  getCustomers,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  getEmployees,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  createPurchase,
  getPurchases,
  updatePurchase,
  deletePurchase,
  createSale,
  getSales,
  updateSale,
  deleteSale,
  createPayment,
  getPayments,
  deletePayment,
  getLedgerEntries,
  getLedger,
  createJournalEntry,
  createJournalEntries
}

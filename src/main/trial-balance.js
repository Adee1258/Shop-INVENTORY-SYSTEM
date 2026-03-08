import { getDb } from './database.js'

export function getTrialBalance({ asOfDate }) {
  const db = getDb()

  // Get all accounts with their current balances
  const accounts = db
    .prepare(
      `
    SELECT account_code, account_name, account_type, balance
    FROM chart_of_accounts 
    ORDER BY account_code
  `
    )
    .all()

  // Calculate opening balances (before the asOfDate)
  let trialBalance = accounts.map((account) => {
    // Get ledger entries up to the specified date
    const entries = db
      .prepare(
        `
      SELECT SUM(debit) as total_debit, SUM(credit) as total_credit
      FROM ledger_entries 
      WHERE account_code = ? AND date < ?
    `
      )
      .get(account.account_code, asOfDate)

    const totalDebit = entries.total_debit || 0
    const totalCredit = entries.total_credit || 0

    // Calculate opening balance based on account type
    let openingBalance = 0
    if (account.account_type === 'assets' || account.account_type === 'expenses') {
      openingBalance = totalDebit - totalCredit
    } else {
      openingBalance = totalCredit - totalDebit
    }

    // Current balance includes all entries up to asOfDate
    const currentEntries = db
      .prepare(
        `
      SELECT SUM(debit) as total_debit, SUM(credit) as total_credit
      FROM ledger_entries 
      WHERE account_code = ? AND date <= ?
    `
      )
      .get(account.account_code, asOfDate)

    const currentDebit = currentEntries.total_debit || 0
    const currentCredit = currentEntries.total_credit || 0

    let currentBalance = 0
    if (account.account_type === 'assets' || account.account_type === 'expenses') {
      currentBalance = currentDebit - currentCredit
    } else {
      currentBalance = currentCredit - currentDebit
    }

    // Calculate period changes
    const periodDebit = currentDebit - totalDebit
    const periodCredit = currentCredit - totalCredit

    return {
      accountCode: account.account_code,
      accountName: account.account_name,
      accountType: account.account_type,
      openingBalance: openingBalance,
      periodDebit: periodDebit,
      periodCredit: periodCredit,
      currentBalance: currentBalance
    }
  })

  // Parties: keep as-of ledger-based values for A-002 (Receivables) and L-001 (Payables)

  return trialBalance
}

export function getOpeningBalanceTrialBalance({ asOfDate }) {
  const db = getDb()

  // Get all accounts
  const accounts = db
    .prepare(
      `
    SELECT account_code, account_name, account_type, balance
    FROM chart_of_accounts 
    ORDER BY account_code
  `
    )
    .all()

  // Calculate opening balances as of the specified date
  let openingBalances = accounts.map((account) => {
    // Get all ledger entries before the specified date
    const entries = db
      .prepare(
        `
      SELECT SUM(debit) as total_debit, SUM(credit) as total_credit
      FROM ledger_entries 
      WHERE account_code = ? AND date < ?
    `
      )
      .get(account.account_code, asOfDate)

    const totalDebit = entries.total_debit || 0
    const totalCredit = entries.total_credit || 0

    // Calculate opening balance based on account type
    let openingBalance = 0
    if (account.account_type === 'assets' || account.account_type === 'expenses') {
      openingBalance = totalDebit - totalCredit
    } else {
      openingBalance = totalCredit - totalDebit
    }

    return {
      accountCode: account.account_code,
      accountName: account.account_name,
      accountType: account.account_type,
      openingBalance: openingBalance
    }
  })

  // Parties: keep as-of ledger-based values

  return openingBalances
}

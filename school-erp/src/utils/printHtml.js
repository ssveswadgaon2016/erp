import { getExpenseLedgerBillHtml } from '../services/api';

export const openPrintWindowShell = (title = 'Preparing Expense Ledger Bill...') => {
  const win = window.open('', '_blank', 'width=920,height=900');
  if (!win) return null;
  win.document.open();
  win.document.write(
    `<!DOCTYPE html><html><head><title>${title}</title></head><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#334155;">Preparing printable ledger bill...</body></html>`
  );
  win.document.close();
  return win;
};

export const printExpenseLedgerBill = async (expenseId, existingWindow = null) => {
  const win = existingWindow || openPrintWindowShell();
  if (!win) {
    throw new Error('Please allow popups for this site to print the ledger bill.');
  }
  try {
    const html = await getExpenseLedgerBillHtml(expenseId);
    win.document.open();
    win.document.write(html);
    win.document.close();
  } catch (err) {
    try {
      win.close();
    } catch {
      // ignore close errors
    }
    throw err;
  }
};

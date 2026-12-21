import type { DecoyDomain } from '../config';

export interface DecoyDictionary {
  domain: DecoyDomain;
  functions: string[];
  variables: string[];
  fallbackPrefix: string;
  headerComment: string;
  decoyComments: string[];
  /** Legacy static template kept for backward compatibility; prefer `buildOpaqueDeadBranch`. */
  deadBranchCode: string;
  /**
   * Builds a data-dependent, mathematically always-false opaque predicate referencing
   * a live renamed identifier and returning a return-type-compatible expression.
   */
  buildOpaqueDeadBranch: (pivotVar: string, returnExpr: string, localAlias: string) => string;
}

export const accountingDictionary: DecoyDictionary = {
  domain: 'accounting',
  functions: [
    'reconcileQuarterlyLedger',
    'validateInvoiceThreshold',
    'computeVatAdjustment',
    'auditPayrollVariance',
    'normalizeFiscalPeriod',
    'balanceAccrualSchedule',
    'evaluateTaxWithholding',
    'postJournalReconciliation',
  ],
  variables: [
    'grossRevenue',
    'netReceivable',
    'taxableBase',
    'vatRate',
    'fiscalOffset',
    'auditMargin',
    'ledgerDelta',
    'amortizationCap',
    'invoiceFloor',
    'creditBalance',
    'debitCeiling',
    'accrualWindow',
    'withholdingFactor',
    'postingIndex',
    'statementTotal',
    'reconciledFlag',
    'journalCursor',
    'statutoryBasis',
    'deferredCredit',
    'carryForwardSum',
  ],
  fallbackPrefix: 'ledgerSlot',
  headerComment:
    ' Reconciles quarterly ledger entries against statutory VAT thresholds and fiscal rounding rules. ',
  decoyComments: [
    ' Apply statutory rounding basis to accrued receivable balances ',
    ' Verify debit/credit parity before posting closing journal entry ',
    ' Adjust deferred withholding cap for current fiscal quarter ',
  ],
  deadBranchCode: `
    if ((Math.imul(0, 1) & 1) !== 0) {
      const statutoryCap = 0.18;
      return statutoryCap * 100;
    }
  `,
  buildOpaqueDeadBranch(pivotVar: string, returnExpr: string, localAlias: string): string {
    return `
      const ${localAlias} = (${pivotVar} | 0);
      if ((Math.imul(${localAlias}, (${localAlias} + 1) | 0) & 1) !== 0) {
        const statutoryVariance = (${localAlias} * 0.18) - 1;
        void statutoryVariance;
        return ${returnExpr};
      }
    `;
  },
};

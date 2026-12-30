export type CurrencyCode = 'PEN' | 'USD';

export type PaymentMethodType = 'debit' | 'credit' | 'cash';

export interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  budgetLimit?: number;
}

export interface PaymentMethod {
  id: string;
  name: string;
  type: PaymentMethodType;
  billingCloseDay?: number; // Día de corte
  paymentDueDay?: number;   // Día de pago
  color: string;
  icon: string;
  isActive: boolean;
  creditLimit?: number;
  initialDebt?: number; // Deuda previa arrastrada de meses anteriores (ej. Agosto)
}

export interface Transaction {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  categoryId: string;
  paymentMethodId: string;
  currency: CurrencyCode;
  originalAmount: number;
  exchangeRate: number;
  amountPen: number;
  paymentDueDate: string; // YYYY-MM-DD (Calculado por ciclo)
  hasCustomDueDate?: boolean;
  isFixedSubscription?: boolean;
  isRefund?: boolean;
  isInstallment?: boolean;
  totalInstallments?: number;
  currentInstallment?: number;
  installmentPlanId?: string;
  originalTotalAmount?: number;
  hasInterest?: boolean;
  notes?: string;
  createdAt?: string;
  anchorDay?: number;
  isAuditConfirmed?: boolean;
}

export interface ReceivablePayment {
  id: string;
  receivableId?: string;
  amountPaid: number;
  amount: number;
  paymentDate: string;
  paymentMethodId?: string;
  notes?: string;
  createdAt?: string;
}

export interface Receivable {
  id: string;
  debtorName: string;
  description: string;
  originalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  currency?: CurrencyCode;
  exchangeRate?: number;
  amountPen?: number;
  loanDate?: string;
  status: 'pending' | 'partial' | 'paid';
  dueDate?: string;
  isDebitedFromAccount?: boolean;
  fundingPaymentMethodId?: string;
  createdAt: string;
  updatedAt?: string;
  payments?: ReceivablePayment[];
}

export interface SalaryIncome {
  id: string;
  source: string;
  amount: number;
  payDay: number;
  isReceivedThisMonth?: boolean;
}

export interface OtherIncome {
  id: string;
  description: string;
  amount: number;
  receivedDate: string;
}

export interface MonthlyBudget {
  year: number;
  month: number;
  baseSalary: number;
  salaries?: SalaryIncome[];
  initialDebitBalance: number;
  otherIncomes: OtherIncome[];
  notes?: string;
}

export interface CardDebtSummary {
  paymentMethodId: string;
  cardName: string;
  cardColor: string;
  consumedThisMonth: number;
  consumedToDate: number;
  paidThisMonth: number;
  paidToDate: number;
  initialDebt?: number;
  totalAccumulatedDebt: number; // Consolidado en Soles (congelado con TC histórico por compra)
  totalAccumulatedDebtPen?: number; // Componente puro en Soles (Bimonetario)
  hasPositiveBalance?: boolean;
  creditBalanceAmount?: number;
  netBalance?: number;
  netBalancePen?: number;
  billingCloseDay: number;
  paymentDueDay: number;
  daysUntilClose: number;
  daysUntilPayment: number;
  creditDaysAdvantage: number;
  dueInSelectedMonth: number;
  dueInSelectedMonthPen?: number;
  paidInSelectedMonth: number;
  paidInSelectedMonthPen?: number;
  netDueInSelectedMonth: number;
  netDueInSelectedMonthPen?: number;
  isPaidThisMonth: boolean;
  overdueFromPastMonths?: number;
  // Campos bimoneda (consumos y deudas en USD)
  hasUsdDebt?: boolean;
  consumedThisMonthPen?: number;
  consumedThisMonthUsd?: number;
  consumedToDatePen?: number;
  consumedToDateUsd?: number;
  dueInSelectedMonthUsd?: number;
  paidThisMonthPen?: number;
  paidThisMonthUsd?: number;
  paidToDatePen?: number;
  paidToDateUsd?: number;
  totalAccumulatedDebtUsd?: number; // Componente puro en Dólares (Bimonetario)
  netDueInSelectedMonthUsd?: number;
  paidInAdvanceForSelectedMonth?: number;
  // Campos de compras en cuotas y disponibilidad bancaria
  futureInstallmentsDebt?: number;
  futureInstallmentsDebtPen?: number;
  futureInstallmentsDebtUsd?: number;
  availableCredit?: number;
  totalInstallmentPlansCount?: number;
}

export interface CardPayment {
  id?: string;
  paymentMethodId: string;
  amountPaid: number; // Monto efectivamente debitado en soles (o monto nominal si es PEN)
  paymentDate: string;
  sourceType?: 'DEBIT_ACCOUNT' | 'MERCHANT_REFUND' | 'BANK_CREDIT' | 'USD_SAVINGS_ACCOUNT';
  currency?: CurrencyCode;
  originalAmount?: number;
  exchangeRate?: number;
  amountPen?: number;
  itfAmount?: number; // Impuesto ITF retenido por el banco (0.005%)
  notes?: string;
  targetMonth?: string; // Ciclo o mes de vencimiento objetivo (ej. '2026-10' o 'EXTRAORDINARY')
}

export interface CardMonthCoverage {
  cardId: string;
  monthKey: string;              // 'YYYY-MM'
  representativeDueDate: string; // 'YYYY-MM-DD'
  billedDuePen: number;
  billedDueUsd: number;
  coveredPen: number;
  coveredUsd: number;
  unpaidPen: number;
  unpaidUsd: number;
  paidInAdvancePen: number;      // Abonado en meses anteriores a monthKey
  paidInMonthPen: number;        // Abonado en el mismo monthKey
  isCovered: boolean;
}

export interface CardPendingCycle {
  monthKey: string;              // 'YYYY-MM' de vencimiento
  dueDate: string;               // 'YYYY-MM-DD' fecha límite de pago
  closeDate: string;             // 'YYYY-MM-DD' fecha de corte de facturación
  startDate: string;             // 'YYYY-MM-DD' fecha de inicio del ciclo facturado
  unpaidPen: number;
  unpaidUsd: number;
  unpaidUsdInPen?: number;
  billedPen: number;
  billedUsd: number;
  coveredPen: number;
  coveredUsd: number;
  isClosed: boolean;             // true si el corte ya ocurrió a la fecha
  isOverdue: boolean;            // true si ya venció y hay saldo impago
  cycleName: string;             // Ej: "Estado de cuenta al 26/10"
  periodLabel: string;           // Ej: "26/09 al 26/10"
  label: string;                 // Etiqueta completa con corte, periodo y vencimiento
  txCount: number;
}

export interface CardAmortizationSchedule {
  byCardAndMonth: Map<string, CardMonthCoverage>;
  unpaidPenByMonth: Map<string, number>;
  unpaidUsdByMonth: Map<string, number>;
  unpaidTotalPenByMonth: Map<string, number>;
  unpaidUsdInPenByMonth: Map<string, number>;
  unpaidBilledTotalPenByMonth?: Map<string, number>; // impago ya facturado (ciclo cerrado), por mes de vencimiento
  billedPenByMonth: Map<string, number>;
  billedUsdByMonth: Map<string, number>;
  paidInAdvanceByMonth: Map<string, number>;
  pendingCyclesByCard: Map<string, CardPendingCycle[]>;
}

export interface PayablePayment {
  id: string;
  payableId?: string;
  amountPaid: number;
  amount: number;
  paymentDate: string;
  paymentMethodId?: string;
  notes?: string;
  createdAt?: string;
}

export interface Payable {
  id: string;
  creditorName: string;
  description: string;
  totalAmount: number;
  originalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  currency?: 'PEN' | 'USD';
  exchangeRate?: number;
  amountPen?: number;
  issueDate: string;
  createdAt?: string;
  dueDate?: string;
  isCreditedToDebit?: boolean;
  status: 'PENDING' | 'PARTIALLY_PAID' | 'PAID';
  notes?: string;
  payments?: PayablePayment[];
}

export interface CreditorGroup {
  key: string;
  creditorName: string;
  items: Payable[];
  totalOriginal: number;
  totalPaid: number;
  totalRemaining: number;
  totalOriginalUsd?: number;
  totalPaidUsd?: number;
  totalRemainingUsd?: number;
  hasUsd?: boolean;
  isPureUsd?: boolean;
  paidPercentage: number;
  isFullyPaid: boolean;
}

export interface LiquidityDiagnostic {
  totalAvailable: number;         // Saldo Inicial + Sueldo + Otros Ingresos + Cobros a Terceros
  realCashOutflow: number;        // Salida real del mes (Débito del mes + Vencimientos de Tarjeta este mes)
  liquidityMargin: number;        // totalAvailable - realCashOutflow
  isPositive: boolean;            // Margen >= 0
  statusText: string;             // "Alcanza: sobra S/ X.XX" o "NO ALCANZA: falta S/ X.XX"
  savingsRatePercentage: number;  // (Ingresos - Gastos) / Ingresos
  totalExpensesConsumed: number;  // Suma de gastos con fecha de este mes
  simpleRemaining: number;        // Ingresos - Gastos de este mes
}

export interface StatementTransaction {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  amount: number; // Importe en la moneda del movimiento (ver currency)
  currency?: CurrencyCode; // Moneda del movimiento en el extracto (PEN por defecto)
  type: 'debit' | 'credit';
  originalRowIndex?: number;
}

export type ReconciliationMatchStatus = 'matched' | 'unmatched_in_app' | 'unmatched_in_bank' | 'amount_mismatch';

export interface ReconciliationItem {
  id: string;
  status: ReconciliationMatchStatus;
  statementTx?: StatementTransaction;
  appTx?: Transaction;
  confidence: number; // 0 to 1
  difference?: number;
  suggestedCategory?: string;
  notes?: string;
}

export interface ReconciliationSummary {
  totalStatementAmount: number;
  totalAppAmount: number;
  matchedCount: number;
  unmatchedInAppCount: number;
  unmatchedInBankCount: number;
  mismatchCount: number;
  matchPercentage: number;
  netDifference: number;
  items: ReconciliationItem[];
}

export interface AIAnomaly {
  id: string;
  type: 'duplicate_charge' | 'unusual_spike' | 'unregistered_subscription' | 'close_day_warning';
  severity: 'low' | 'medium' | 'high';
  title: string;
  description: string;
  transactionId?: string;
  amount?: number;
  date?: string;
  suggestedAction?: string;
  merchantName?: string;
  relatedTransactionIds?: string[];
}

export interface CashflowForecastMonth {
  year: number;
  month: number;
  monthLabel: string;
  projectedInitialBalance: number;
  expectedIncome: number;
  fixedExpenses: number;
  projectedVariableExpenses: number;
  projectedCardOutflows: number;
  totalProjectedOutflow: number;
  projectedEndingBalance: number;
  liquidityMargin: number;
  isDeficitRisk: boolean;
  // Deudas propias con vencimiento programado en este mes (salida) y cobranzas
  // esperadas de terceros con fecha de devolución en este mes (entrada).
  scheduledDebtDue?: number;
  scheduledReceivableDue?: number;
}

export interface DebtConfirmData {
  type: 'payable' | 'receivable';
  title: string;
  partyName: string;
  description: string;
  amount: number;
  currency?: 'PEN' | 'USD';
  exchangeRate?: number;
  amountPen?: number;
  date: string;
  currentRemaining: number;
  newRemaining: number;
  notes?: string;
  isDirectAction?: boolean;
  onConfirm: () => void;
}

export type CardLiquidityStatus = 'COVERED' | 'SALARY_MISMATCH' | 'DEFICIT' | 'PAID';

export interface CardLiquidityCoverage {
  status: CardLiquidityStatus;
  estimatedDebitAtDueDate: number; // Saldo disponible estimado a la fecha del pago
  requiredAmount: number;          // Monto a pagar de esta tarjeta
  shortfallAmount: number;         // Déficit puntual a la fecha del pago (si aplica)
  salaryPayDay: number;            // Día programado de abono del sueldo principal
  salaryDate: string;              // Fecha estimada del próximo sueldo (YYYY-MM-DD)
  salaryIsAfterDue: boolean;       // True si el sueldo ingresa después de la fecha de vencimiento
  salaryAmount: number;            // Monto de sueldo que entra después
  projectedBalanceMonthEnd: number;// Saldo proyectado a fin de mes
  daysDiffSalaryVsDue: number;     // Días de desfase entre sueldo y vencimiento (positivo = sueldo llega N días después)
  headline?: string;               // Título de estado formal fintech (ej. 'Desfase pre-abono')
  message: string;                 // Diagnóstico técnico y conciso
  actionTip?: string;              // Sugerencia operativa (pago parcial, cambio de ciclo)
  remainingAfterPayment?: number;  // Saldo remanente tras este pago
  includedExtraIncomes?: number;   // Monto de ingresos adicionales considerados en esta ventana
}

export interface CardPaymentPlanItem {
  cardId: string;
  cardName: string;
  cardColor: string;
  billingCloseDay: number;
  paymentDueDay: number;
  limit: number;
  totalUnpaid: number;
  utilizationPct: number;
  nextDueDate: string | null;
  nextDueAmount: number;
  nextDuePen?: number;
  nextDueUsd?: number;
  isOverdue: boolean;
  nextCloseDate: string | null;
  scorePayByDate: string | null;
  nextDueIsBilled?: boolean;        // true si el próximo pago ya está en un estado de cuenta cerrado
  liquidityCoverage?: CardLiquidityCoverage;
}

export interface CardsGlobalLiquidityAssessment {
  items: CardPaymentPlanItem[];
  hasAnySalaryMismatch: boolean;
  hasAnyDeficit: boolean;
  allCovered: boolean;
  totalDueSoon: number;
  totalDueBeforeSalary: number;
  currentAvailableToday: number;
  shortfallBeforeSalary: number;
  primarySalaryPayDay: number;
  primarySalaryAmount: number;
  isSalaryCreditedToday: boolean;
  summaryMessage: string;
  recommendedAction?: string;
  lowestBalance: number;              // Saldo más bajo que tendrá tu cuenta tras los próximos pagos de tarjeta
  lowestBalanceDate: string | null;   // Fecha (YYYY-MM-DD) en que se alcanza ese saldo
  gapSalaryDate: string | null;       // Primer sueldo que entra después de ese punto
  gapCardNames: string[];             // Tarjetas cuyo pago cae antes de ese sueldo y no alcanza
  deficitAfterSalaryAmount: number;   // Lo que aún faltaría después de ese sueldo (0 si el sueldo lo cubre)
}

export type PrepaymentMode = 'REDUCE_TERM' | 'REDUCE_AMOUNT';

export interface ActiveInstallmentPlanInfo {
  planId: string;
  description: string;
  totalInstallments: number;
  remainingInstallments: number;
  currentInstallment: number;
  monthlyAmount: number;
  remainingDebt: number;
  currency: CurrencyCode;
  nextDueDate?: string;
  futureTransactionIds?: string[];
  /** Precio de la compra (sin intereses). */
  purchaseAmount?: number;
  /** Lo que suman todas las cuotas del plan, con intereses. */
  totalWithInterest?: number;
  totalInterest?: number;
  hasInterest?: boolean;
  /** Deuda del plan hoy, como la muestra el banco: cuotas facturadas sin pagar + capital de las que faltan facturar. */
  currentDebt?: number;
}

export interface ApplyPrepaymentParams {
  allTransactions: Transaction[];
  planId: string;
  prepaymentAmount: number;
  mode: PrepaymentMode;
  paymentDate?: string;
  cardPayments?: CardPayment[];
  paymentMethods?: PaymentMethod[];
  cardAmortization?: CardAmortizationSchedule;
  /** Id del abono que origina el prepago: marca cada cambio para poder deshacerlo solo a él. */
  prepaymentId?: string;
  /** Moneda del abono. Si difiere de la del plan, el monto se convierte con exchangeRate. */
  prepaymentCurrency?: CurrencyCode;
  /** Tipo de cambio del abono (PEN por USD). */
  exchangeRate?: number;
}

/** Cuota eliminada por un prepago "reducir plazo": lo necesario para recrearla al revertirlo. */
export interface LiquidatedInstallment {
  id: string;
  date: string;
  paymentDueDate: string;
  originalAmount: number;
  amountPen: number;
  exchangeRate: number;
  createdAt?: string;
}

/** Datos para deshacer un prepago, guardados en las notas de su abono. */
export interface PrepaymentUndoInfo {
  planId: string;
  liquidated: LiquidatedInstallment[];
  template?: {
    description: string;
    categoryId: string;
    paymentMethodId: string;
    currency: CurrencyCode;
    originalTotalAmount?: number;
    hasInterest?: boolean;
  };
}

export interface ApplyPrepaymentResult {
  updatedTransactions: Transaction[];
  deletedTransactionIds: string[];
  newTransactionsList: Transaction[];
  /** Información para revertir este prepago (cuotas liquidadas y plantilla del plan). */
  undo?: PrepaymentUndoInfo;
  summary: {
    planDescription: string;
    previousRemainingDebt: number;
    newRemainingDebt: number;
    eliminatedCount?: number;
    newMonthlyAmount?: number;
  };
}



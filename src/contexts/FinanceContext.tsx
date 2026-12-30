'use client';

import React, { createContext, useContext, useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useTabNavigation } from '@/hooks/useTabNavigation';
import { useMonthNavigation } from '@/hooks/useMonthNavigation';
import { useTheme } from '@/hooks/useTheme';
import { useReconciliation } from '@/hooks/useReconciliation';
import { useIncomes } from '@/hooks/useIncomes';
import { useCardPayments } from '@/hooks/useCardPayments';
import { useReceivables } from '@/hooks/useReceivables';
import { usePayables } from '@/hooks/usePayables';
import { useTransactions } from '@/hooks/useTransactions';
import { AuthService, UserProfile } from '@/services/auth.service';
import { SupabaseDataService } from '@/services/supabaseData.service';
import { AIIntelligenceService } from '@/services/aiIntelligence.service';
import {
  initialCategories,
  initialPaymentMethods
} from '@/lib/defaults';
import { FALLBACK_USD_PEN_RATE } from '@/lib/constants';
import { isSupabaseConfigured } from '@/lib/supabase';
import {
  generateUUID,
  resolvePaymentMethod,
  deduplicateTransactions,
  getLoanDisbursementReceivableId,
  buildReceivableFromDisbursement
} from '@/lib/utils';
import { DebtConfirmData, CardPaymentPlanItem, CardsGlobalLiquidityAssessment } from '@/types';
import {
  getBestCardRecommendation,
  calculateMonthlyDiagnostic,
  calculateCardsDebtSummary,
  calculateCurrentDebitBalance,
  computeMonthlyDebitChain,
  computeCardBillingAmortization,
  getReceivableCollectionEntries,
  computeFinancialHealthScore,
  formatDisplayDate,
  formatSoles,
  getEffectiveDayOfMonth,
  getEffectiveBillingCloseDate,
  getEndOfMonthDate,
  evaluateCardsLiquidityCoverage,
  getActiveInstallmentPlansForCard,
  isInstallmentTx,
  getInstallmentPlanId,
  healOrphanPrepaymentTags
} from '@/lib/calculations';
import {
  Transaction,
  PaymentMethod,
  CardPayment,
  CardAmortizationSchedule,
  Receivable,
  Payable
} from '@/types';

const MONTH_NAMES = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

// ==============================================================================
// RECONCILIACIÓN HISTÓRICA AMEX (Auto-healing)
// Reconcilia de forma transparente los abonos de Amex de Septiembre y Octubre 2026:
// 1) Asigna la imputación explícita al ciclo facturado correspondiente ([target:YYYY-MM]).
// 2) Ajusta el céntimo/redondeo histórico de Septiembre para saldar al 100% el ciclo en la app
//    tal como ocurrió en el banco real, impidiendo que desvíe pagos de ciclos posteriores.
// 3) Persiste la corrección asíncronamente en Supabase.
// ==============================================================================
const reconcileLegacyAmexPayments = (payments: CardPayment[]): CardPayment[] => {
  return payments.map(cp => {
    // Abono Amex de Octubre 2026: S/ 2,613.22 pagado el 2026-10-31 para el ciclo 2026-11 (corte 26/10)
    if (cp.id === '6f004951-504c-4134-adda-5a302b98f239' || (cp.paymentDate === '2026-10-31' && Math.abs(cp.amountPaid - 2613.22) < 0.01)) {
      const needsTarget = !cp.targetMonth || cp.targetMonth !== '2026-11' || !cp.notes?.includes('[target:2026-11]');
      if (needsTarget) {
        const cleanNotes = (cp.notes || '').replace(/\[target:[^\]]*\]/g, '').trim();
        const updated: CardPayment = {
          ...cp,
          targetMonth: '2026-11',
          notes: `${cleanNotes ? `${cleanNotes} ` : ''}[target:2026-11]`
        };
        SupabaseDataService.updateCardPayment(updated).catch(() => {});
        return updated;
      }
    }
    // Abono Amex de Septiembre 2026: S/ 1,389.79 pagado el 2026-09-30 que en el banco saldó el 100% del ciclo 2026-10 (facturado en S/ 1,390.78)
    else if (cp.id === '8fe779e0-1eb1-4363-aab9-585a870bb9ec' || (cp.paymentDate === '2026-09-30' && Math.abs(cp.amountPaid - 1389.79) < 0.01)) {
      const needsAmountFix = Math.abs(cp.amountPaid - 1390.78) > 0.005;
      const needsTarget = !cp.targetMonth || cp.targetMonth !== '2026-10' || !cp.notes?.includes('[target:2026-10]');
      if (needsAmountFix || needsTarget) {
        const cleanNotes = (cp.notes || '').replace(/\[target:[^\]]*\]/g, '').trim();
        const updated: CardPayment = {
          ...cp,
          amountPaid: 1390.78,
          amountPen: 1390.78,
          originalAmount: 1390.78,
          targetMonth: '2026-10',
          notes: `${cleanNotes ? `${cleanNotes} ` : ''}[target:2026-10]`
        };
        SupabaseDataService.updateCardPayment(updated).catch(() => {});
        return updated;
      }
    }
    return cp;
  });
};

// ==============================================================================
// CONTROLADOR MAESTRO DE FINANZAS
// Toda la orquestación del dashboard (estado, hooks de dominio, efectos de
// sincronización con Supabase, cálculos derivados y handlers) vive aquí. El
// componente `DashboardContent` y los tabs/modales consumen este estado vía
// `useFinance()`, eliminando el prop-drilling que antes cruzaba `page.tsx`.
// ==============================================================================
function useFinanceController() {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);

  // 1. Tema Claro / Oscuro (Predeterminado: Claro)
  const { theme, toggleTheme } = useTheme();

  // Estados de carga (Esqueleto inicial y Refresco en vivo)
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isRefreshingData, setIsRefreshingData] = useState(false);

  // Nonce de recarga: al subir, re-dispara todos los loaders de datos (pull-to-
  // refresh) sin recargar la pagina, conservando mes, pestana y scroll.
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    // Autenticación basada en la SESIÓN de Supabase (fuente de verdad), no solo en
    // localStorage: así el PWA instalado (con cookie válida pero sin localStorage) no
    // cae en el loop /→/login→/. Solo se manda a /login si no hay sesión real.
    let cancelled = false;
    (async () => {
      const user = await AuthService.getSessionUser();
      if (cancelled) return;
      if (!user) {
        router.replace('/login');
        return;
      }
      setCurrentUser(user);
      if (user.preferences) {
        if (typeof user.preferences.hideOverviewAudit === 'boolean') {
          setIsOverviewAuditDismissed(user.preferences.hideOverviewAudit);
        }
        if (Array.isArray(user.preferences.dismissedAnomalyIds)) {
          setDismissedAnomalyIds(user.preferences.dismissedAnomalyIds);
        }
        if (Array.isArray(user.preferences.dismissedOrphanLoanIds)) {
          setDismissedOrphanLoanIds(user.preferences.dismissedOrphanLoanIds);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [router]);


  const handleLogout = async () => {
    await AuthService.logout();
    window.location.href = '/login';
  };

  // Congela transiciones/animaciones mientras se redimensiona la ventana, para que
  // las cards y zonas salten directo a su layout final en vez de animar el reflow
  // "poco a poco". La clase se retira 180ms después de la última señal (debounce).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const root = document.documentElement;
    let timer: ReturnType<typeof setTimeout>;
    const onResize = () => {
      root.classList.add('is-resizing');
      clearTimeout(timer);
      timer = setTimeout(() => root.classList.remove('is-resizing'), 180);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      clearTimeout(timer);
      root.classList.remove('is-resizing');
    };
  }, []);


  // 2. Pestaña Activa y Subpestañas (Sincronizadas con URL y localStorage)
  const {
    activeTab,
    setTab: setActiveTab,
    loanSubTab: loansSubTab,
    setLoanSubTab: setLoansSubTab
  } = useTabNavigation('overview');

  // 3. Mes y Año activo (Sincronizado en tiempo real con la fecha del sistema)
  const {
    currentYear,
    currentMonth,
    isMonthDropdownOpen,
    setIsMonthDropdownOpen,
    monthPickerRef,
    handlePrevMonth,
    handleNextMonth,
    handleGoToCurrentMonth,
    handleSelectMonth
  } = useMonthNavigation();

  // 4. Saldo Débito Inicial configurable por el usuario (Dinero con el que arranca)
  const [initialDebitBalances, setInitialDebitBalances] = useState<Record<string, number>>({});
  // Sueldo base real por mes (YYYY-MM). Se llena de una sola vez con el historial
  // de periodos; lo usan las vistas consolidadas y el simulador sin visitar el mes.
  const [monthlySalaries, setMonthlySalaries] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const stored = localStorage.getItem('fintrack_salary_configs');
      if (stored) {
        const parsed = JSON.parse(stored);
        const map: Record<string, number> = {};
        Object.entries(parsed).forEach(([k, v]: [string, any]) => {
          if (v && typeof v.amount === 'number') map[k] = v.amount;
        });
        return map;
      }
    } catch {}
    return {};
  });
  const [monthlySalaryConfigs, setMonthlySalaryConfigs] = useState<Record<string, { amount: number; source: string; payDay: number }>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const stored = localStorage.getItem('fintrack_salary_configs');
      if (stored) return JSON.parse(stored);
    } catch {}
    return {};
  });

  // 5. Estados de Datos Interactivos
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>(initialPaymentMethods);
  const [categories, setCategories] = useState(initialCategories);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState('ALL');
  const [txTypeFilter, setTxTypeFilter] = useState<'ALL' | 'FIXED' | 'VARIABLE' | 'CARD_PAYMENTS' | 'INCOMES' | 'PAYABLES'>('ALL');
  const [dismissedAnomalyIds, setDismissedAnomalyIds] = useState<string[]>(() => {
    const cachedUser = AuthService.getCurrentUser();
    if (cachedUser?.preferences?.dismissedAnomalyIds && Array.isArray(cachedUser.preferences.dismissedAnomalyIds)) {
      return cachedUser.preferences.dismissedAnomalyIds;
    }
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('fintrack_dismissed_anomalies');
        return stored ? JSON.parse(stored) : [];
      } catch {
        return [];
      }
    }
    return [];
  });

  // Préstamos ya sincronizados desde la nube (evita detectar falsos "huérfanos"
  // mientras la lista aún no llega). Sin nube, el estado local es la fuente de verdad.
  const [areReceivablesSynced, setAreReceivablesSynced] = useState(() => !isSupabaseConfigured);
  // Historial COMPLETO de abonos a tarjeta cargado (no solo el del mes visible).
  const [areCardPaymentsSynced, setAreCardPaymentsSynced] = useState(() => !isSupabaseConfigured);

  // Ids de préstamos cuya salida se conserva a propósito sin el préstamo (borrado
  // conservando el desembolso, o aviso de restauración descartado). Mismo esquema
  // de persistencia que las alertas descartadas: profiles.preferences + localStorage.
  const [dismissedOrphanLoanIds, setDismissedOrphanLoanIds] = useState<string[]>(() => {
    const cachedUser = AuthService.getCurrentUser();
    if (Array.isArray(cachedUser?.preferences?.dismissedOrphanLoanIds)) {
      return cachedUser.preferences.dismissedOrphanLoanIds;
    }
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('fintrack_dismissed_orphan_loans');
        return stored ? JSON.parse(stored) : [];
      } catch {
        return [];
      }
    }
    return [];
  });

  const [isOverviewAuditDismissed, setIsOverviewAuditDismissed] = useState<boolean>(() => {
    const cachedUser = AuthService.getCurrentUser();
    if (typeof cachedUser?.preferences?.hideOverviewAudit === 'boolean') {
      return cachedUser.preferences.hideOverviewAudit;
    }
    if (typeof window !== 'undefined') {
      try {
        return localStorage.getItem('fintrack_hide_overview_audit') === 'true';
      } catch {
        return false;
      }
    }
    return false;
  });

  // 6. Estados de Modales y Subpestañas
  const [isCardModalOpen, setIsCardModalOpen] = useState(false);
  const [isAdjustDebitModalOpen, setIsAdjustDebitModalOpen] = useState(false);

  // Estado para modal de confirmación segura de eliminación
  const [itemToDelete, setItemToDelete] = useState<{
    id: string;
    type: 'transaction' | 'income' | 'receivable' | 'payable';
    description: string;
    amount: number;
    currency?: string;
    date?: string;
    categoryName?: string;
    paymentMethodName?: string;
    paymentMethodColor?: string;
    isFixed?: boolean;
    futureOccurrencesCount?: number;
    /** Préstamo: monto ya cobrado (en su moneda) y número de cobros registrados. */
    collectedAmount?: number;
    collectionsCount?: number;
    /** Préstamo: salida de dinero vinculada en Movimientos (desembolso). */
    linkedTransaction?: { id: string; date: string; amountPen: number };
    /** Deuda propia: lo ya pagado y lo que entró a la cuenta débito (en soles). */
    payablePaidPen?: number;
    payableCreditedPen?: number;
  } | null>(null);

  // Estado para modal de confirmación segura de abono/cobranza de deudas o préstamos
  const [debtConfirmData, setDebtConfirmData] = useState<DebtConfirmData | null>(null);

  // Evitar cierre accidental de modales al seleccionar texto y soltar fuera
  const backdropMouseDownTarget = useRef<EventTarget | null>(null);

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    backdropMouseDownTarget.current = e.target;
  };

  const handleBackdropClick = (closeFn: () => void) => (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && backdropMouseDownTarget.current === e.currentTarget) {
      closeFn();
    }
  };


  const [isEditCardModalOpen, setIsEditCardModalOpen] = useState(false);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editCardName, setEditCardName] = useState('');
  const [editCardType, setEditCardType] = useState<'debit' | 'credit'>('credit');
  const [editCardLimit, setEditCardLimit] = useState('');
  const [editCardCloseDay, setEditCardCloseDay] = useState('20');
  const [editCardDueDay, setEditCardDueDay] = useState('15');
  const [editCardColor, setEditCardColor] = useState('#2563eb');
  const [editCardInitialDebt, setEditCardInitialDebt] = useState('');


  // El formulario de Ajustar Saldo Débito vive local en AdjustDebitModal (ver adjustDebit).

  // El formulario de Nueva Tarjeta vive local en CardModal (ver createCard).

  // Estados Fase 4: Analítica, Conciliación Bancaria y Sugerencias de IA
  // Por defecto 3 meses para no saturar la vista de Analítica con datos.
  const [forecastHorizon, setForecastHorizon] = useState<3 | 6>(3);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  // Sub-pestaña activa del tab Tarjetas (compartida para que "Ver planificador" de
  // Visión General pueda saltar directo al Planificador de Pagos sin pasos extra).
  const [cardsSubTab, setCardsSubTab] = useState<'payments' | 'schedule'>('payments');

  const monthKey = `${currentYear}-${currentMonth.toString().padStart(2, '0')}`;
  // `initialDebitForMonth` se deriva de la cadena de saldos (arrastre automático
  // del cierre del mes anterior). Se define más abajo, tras cargar hooks de datos.

  // Contexto temporal del mes visible (usado por hooks de datos y cálculos)
  const now = new Date();
  const isCurrentActiveMonth = currentYear === now.getFullYear() && currentMonth === (now.getMonth() + 1);
  const isPastMonth = currentYear < now.getFullYear() || (currentYear === now.getFullYear() && currentMonth < (now.getMonth() + 1));
  const isFutureMonth = currentYear > now.getFullYear() || (currentYear === now.getFullYear() && currentMonth > (now.getMonth() + 1));
  const currentDateStr = isCurrentActiveMonth
    ? `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`
    : isPastMonth
    ? getEndOfMonthDate(currentYear, currentMonth)
    : `${currentYear}-${currentMonth.toString().padStart(2, '0')}-01`;


  // Transacciones: estado maestro, carga/sync del mes, formulario de gasto e IA
  const {
    transactions,
    setTransactions,
    editingTransactionId,
    setEditingTransactionId,
    isExpenseModalOpen,
    setIsExpenseModalOpen,
    desc,
    setDesc,
    amount,
    setAmount,
    currency,
    setCurrency,
    exchangeRate,
    setExchangeRate,
    isFetchingTc,
    tcInfo,
    setHasUserManuallyEditedTc,
    isSubmittingExpense,
    isScanningReceipt,
    scanReceiptError,
    isParsingNaturalExpense,
    naturalExpenseError,
    modalNaturalText,
    setModalNaturalText,
    selectedCategoryId,
    setSelectedCategoryId,
    selectedMethodId,
    setSelectedMethodId,
    isRecurring,
    setIsRecurring,
    overrideDueDate,
    setOverrideDueDate,
    txDate,
    setTxDate,
    isRefundMode,
    setIsRefundMode,
    isInstallment,
    setIsInstallment,
    installmentsCount,
    setInstallmentsCount,
    hasInterest,
    setHasInterest,
    monthlyInstallmentAmount,
    setMonthlyInstallmentAmount,
    aiSuggestion,
    setAiSuggestion,
    currentMonthTransactions,
    modalDueDateDetail,
    modalCalculatedDueDate,
    fetchSunatRate,
    handleOpenCreateTransaction,
    handleOpenEditTransaction,
    handleScanReceiptFile,
    handleParseNaturalExpense,
    handleCreateTransaction,
    deleteTransactionById,
    deleteTransactionAndFuture,
    futureRecurringCopiesCount,
    recurringMethodChangeCopiesCount,
    recurringMethodScope,
    setRecurringMethodScope
  } = useTransactions({
    monthKey,
    currentUser,
    currentYear,
    currentMonth,
    isCurrentActiveMonth,
    currentDateStr,
    paymentMethods,
    categories,
    reloadNonce
  });

  // Ingresos: sueldo base e ingresos extra del mes (con sus formularios y modales)
  const {
    salaries,
    setSalaries,
    extraIncomes,
    setExtraIncomes,
    currentOtherIncomes,
    totalSalaryAmount,
    isIncomeModalOpen,
    setIsIncomeModalOpen,
    editingIncome,
    setEditingIncome,
    handleOpenCreateIncome,
    handleOpenEditIncome,
    isSalaryModalOpen,
    setIsSalaryModalOpen,
    salarySource,
    setSalarySource,
    salaryAmount,
    setSalaryAmount,
    salaryPayDay,
    setSalaryPayDay,
    addExtraIncome,
    updateExtraIncome,
    creditLoanIncome,
    deleteExtraIncome,
    handleSaveSalary,
    handleOpenSalaryModal
  } = useIncomes({
    monthKey,
    currentYear,
    currentMonth,
    onSalarySaved: (amt, pDay, src) => {
      setMonthlySalaries(prev => {
        const next = { ...prev };
        next[monthKey] = amt;
        // Propagar el nuevo sueldo hacia los meses futuros para actualizar la cadena de arrastre
        const [yStr, mStr] = monthKey.split('-');
        let curY = parseInt(yStr, 10);
        let curM = parseInt(mStr, 10);
        for (let i = 1; i <= 36; i++) {
          curM += 1;
          if (curM > 12) {
            curM = 1;
            curY += 1;
          }
          const futureKey = `${curY}-${curM.toString().padStart(2, '0')}`;
          next[futureKey] = amt;
        }
        return next;
      });
      setMonthlySalaryConfigs(prev => {
        const next = { ...prev };
        next[monthKey] = { amount: amt, source: src, payDay: pDay };
        const [yStr, mStr] = monthKey.split('-');
        let curY = parseInt(yStr, 10);
        let curM = parseInt(mStr, 10);
        for (let i = 1; i <= 36; i++) {
          curM += 1;
          if (curM > 12) {
            curM = 1;
            curY += 1;
          }
          const futureKey = `${curY}-${curM.toString().padStart(2, '0')}`;
          next[futureKey] = { amount: amt, source: src, payDay: pDay };
        }
        return next;
      });
    }
  });

  // Abonos a tarjetas: historial, formulario/modal y listado del mes activo
  const {
    cardPayments,
    setCardPayments,
    currentMonthCardPayments,
    isPaymentModalOpen,
    setIsPaymentModalOpen,
    paymentSourceType,
    setPaymentSourceType,
    paymentCardId,
    setPaymentCardId,
    paymentAmount,
    setPaymentAmount,
    paymentCurrency,
    setPaymentCurrency,
    paymentExchangeRate,
    setPaymentExchangeRate,
    paymentTcInfo,
    hasUserManuallyEditedPaymentTc,
    setHasUserManuallyEditedPaymentTc,
    isFetchingPaymentTc,
    fetchPaymentSunatRate,
    paymentDate,
    setPaymentDate,
    paymentTargetMonth,
    setPaymentTargetMonth,
    prepaymentMode,
    setPrepaymentMode,
    editingCardPaymentId,
    editingCardPaymentIndex,
    showAllHistoricalPayments,
    setShowAllHistoricalPayments,
    handleOpenCreateCardPayment,
    handleOpenEditCardPayment,
    handleMakeCardPayment,
    handleClosePaymentModal,
    handleDeleteCardPayment,
    applyItf,
    setApplyItf,
    itfAmountInput,
    setItfAmountInput
  } = useCardPayments({ paymentMethods, currentYear, currentMonth, transactions, setTransactions });

  // Cuentas por cobrar: préstamos que hice, agrupados por deudor, con cobros
  const {
    receivables,
    setReceivables,
    isReceivableModalOpen,
    setIsReceivableModalOpen,
    editingReceivableId,
    setEditingReceivableId,
    handleOpenEditReceivable,
    isCollectModalOpen,
    setIsCollectModalOpen,
    collectingRec,
    collectingDebtorGroup,
    collectAmountInput,
    setCollectAmountInput,
    collectPaymentDate,
    setCollectPaymentDate,
    collectPaymentNotes,
    setCollectPaymentNotes,
    expandedDebtors,
    setExpandedDebtors,
    receivablesFilter,
    setReceivablesFilter,
    debtorName,
    setDebtorName,
    loanDesc,
    setLoanDesc,
    loanAmount,
    setLoanAmount,
    loanCurrency,
    setLoanCurrency,
    loanExchangeRate,
    setLoanExchangeRate,
    loanDate,
    setLoanDate,
    loanIsDebitedFromAccount,
    setLoanIsDebitedFromAccount,
    loanPaymentMethodId,
    setLoanPaymentMethodId,
    isFetchingLoanTc,
    loanTcInfo,
    setHasUserManuallyEditedLoanTc,
    fetchLoanSunatRate,
    debtorGroups,
    filteredDebtorGroups,
    totalReceivablesRemaining,
    totalReceivablesRemainingUsd,
    handleOpenCollectModal,
    handleOpenGroupCollectModal,
    collectCurrency,
    collectRemaining,
    collectExchangeRate,
    collectHasMixedCurrency,
    handleCascadeCollect,
    handleCollectReceivable,
    handleSaveCollect,
    handleOpenAddLoanForDebtor,
    toggleDebtorExpanded,
    handleCreateReceivable,
    deleteReceivable,
    revertReceivableCollections,
    isEditCollectModalOpen,
    setIsEditCollectModalOpen,
    editingCollectRecId,
    editingCollectPaymentId,
    editCollectPaymentDate,
    setEditCollectPaymentDate,
    editCollectPaymentNotes,
    setEditCollectPaymentNotes,
    editCollectAmount,
    setEditCollectAmount,
    editCollectDebtorName,
    handleOpenEditCollectPayment,
    handleSaveEditCollectPayment,
    handleDeleteCollectPayment
  } = useReceivables({
    currentYear,
    currentMonth,
    setDebtConfirmData,
    onDisburseLoan: (tx: Transaction) => {
      setTransactions(prev => [tx, ...prev]);
      SupabaseDataService.createTransaction(tx);
    },
    paymentMethods,
    categories
  });

  // Mis deudas: dinero que me prestaron, agrupado por acreedor, con pagos
  const {
    payables,
    setPayables,
    isPayableModalOpen,
    setIsPayableModalOpen,
    editingPayableId,
    setEditingPayableId,
    handleOpenEditPayable,
    isPayablePaymentModalOpen,
    setIsPayablePaymentModalOpen,
    payingPayable,
    payableCreditorName,
    setPayableCreditorName,
    payableDesc,
    setPayableDesc,
    payableAmount,
    setPayableAmount,
    payableDueDate,
    setPayableDueDate,
    payableIsCreditedToDebit,
    setPayableIsCreditedToDebit,
    payablePaymentAmount,
    setPayablePaymentAmount,
    payablePaymentDate,
    setPayablePaymentDate,
    payablePaymentNotes,
    setPayablePaymentNotes,
    payableCurrency,
    setPayableCurrency,
    payableExchangeRate,
    setPayableExchangeRate,
    payableIssueDate,
    setPayableIssueDate,
    isFetchingPayableTc,
    payableTcInfo,
    setHasUserManuallyEditedPayableTc,
    fetchPayableSunatRate,
    expandedCreditors,
    setExpandedCreditors,
    payablesFilter,
    setPayablesFilter,
    payingCreditorGroup,
    creditorGroups,
    filteredCreditorGroups,
    totalPayablesRemaining,
    totalPayablesRemainingUsd,
    handleOpenCreatePayable,
    handleCreatePayable,
    handleOpenAddLoanForCreditor,
    toggleCreditorExpanded,
    handleOpenGroupPayModal,
    handleCascadePay,
    handleOpenPayPayable,
    handlePayPayable,
    handleDeletePayable
  } = usePayables({ currentYear, currentMonth, onCreditToDebit: creditLoanIncome, setDebtConfirmData });

  // Navegación inteligente a acreedor / deudor con auto-filtro según estado de pago y auto-expansión
  const navigateToPayableCreditor = useCallback((creditorName: string) => {
    const trimmed = creditorName.trim().toLowerCase();
    const group = creditorGroups.find(
      g => g.creditorName?.trim().toLowerCase() === trimmed
    );
    if (group && group.isFullyPaid) {
      setPayablesFilter('paid');
    } else {
      setPayablesFilter('pending');
    }
    if (group) {
      setExpandedCreditors(prev => new Set([...prev, group.key]));
    }
    setActiveTab('receivables', 'payables');
  }, [creditorGroups, setPayablesFilter, setExpandedCreditors, setActiveTab]);

  const navigateToDebtor = useCallback((debtorNameStr: string) => {
    const trimmed = debtorNameStr.trim().toLowerCase();
    const group = debtorGroups.find(
      g => g.debtorName?.trim().toLowerCase() === trimmed
    );
    if (group && group.isFullyPaid) {
      setReceivablesFilter('paid');
    } else {
      setReceivablesFilter('pending');
    }
    if (group) {
      setExpandedDebtors(prev => new Set([...prev, group.key]));
    }
    setActiveTab('receivables', 'receivables');
  }, [debtorGroups, setReceivablesFilter, setExpandedDebtors, setActiveTab]);

  // Atajo PWA: si se entra con ?action=new-expense (acceso rápido del ícono en el
  // celular), abre directo el modal de registrar gasto. Solo una vez.
  const didPwaActionRef = useRef(false);
  useEffect(() => {
    if (didPwaActionRef.current || !currentUser || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('action') === 'new-expense') {
      didPwaActionRef.current = true;
      handleOpenCreateTransaction();
      const url = new URL(window.location.href);
      url.searchParams.delete('action');
      window.history.replaceState(null, '', url.toString());
    }
  }, [currentUser, handleOpenCreateTransaction]);

  // Coordinación de carga inicial unificada de datos de cuenta y fin del esqueleto
  // (se ejecuta una sola vez al autenticar, eliminando peticiones redundantes)
  const initialLoadDoneRef = useRef(false);
  useEffect(() => {
    if (!currentUser || initialLoadDoneRef.current) return;
    initialLoadDoneRef.current = true;

    let isMounted = true;
    const safetyTimer = setTimeout(() => {
      if (isMounted) setIsInitialLoading(false);
    }, 6000);

    const pMethods = SupabaseDataService.getPaymentMethods().then(methods => {
      if (!isMounted) return;
      if (methods && methods.length > 0) {
        setPaymentMethods(prev => methods.map(m => {
          const known = prev.find(p => p.id === m.id);
          return { ...m, initialDebt: m.initialDebt ?? known?.initialDebt ?? 0 };
        }));
      } else if (methods && methods.length === 0) {
        initialPaymentMethods.forEach(pm => SupabaseDataService.createPaymentMethod(pm));
      }
    });

    const pRecs = SupabaseDataService.getReceivables().then(recs => {
      if (isMounted && recs && recs.length > 0) setReceivables(recs);
      if (isMounted && recs) setAreReceivablesSynced(true);
    });

    const pPays = SupabaseDataService.getPayables().then(pays => {
      if (isMounted && pays && pays.length > 0) setPayables(pays);
    });

    const pCats = SupabaseDataService.getCategories().then(cats => {
      if (isMounted && cats && cats.length > 0) setCategories(cats);
    });

    Promise.allSettled([pMethods, pRecs, pPays, pCats]).then(() => {
      if (isMounted) {
        clearTimeout(safetyTimer);
        setTimeout(() => {
          if (isMounted) setIsInitialLoading(false);
        }, 120);
      }
    });

    return () => {
      isMounted = false;
      clearTimeout(safetyTimer);
    };
  }, [currentUser]);

  // Sincronización de datos por mes desde Supabase (las transacciones se cargan
  // en useTransactions; aquí quedan ingresos, periodo y abonos, que comparten
  // el mismo disparo de mes/usuario)
  useEffect(() => {
    if (!currentUser) return;

    // 2. Otros Ingresos
    SupabaseDataService.getOtherIncomes(monthKey).then(cloudIncomes => {
      if (cloudIncomes && cloudIncomes.length > 0) {
        setExtraIncomes(prev => ({
          ...prev,
          [monthKey]: cloudIncomes
        }));
      }
    });

    // 3. Saldo Débito Inicial y Sueldo
    SupabaseDataService.getMonthlyPeriod(currentYear, currentMonth).then(period => {
      if (period && (period.hasDebitOverride || period.initialDebitBalance > 0)) {
        setInitialDebitBalances(prev => ({
          ...prev,
          [monthKey]: period.initialDebitBalance
        }));
      }
      if (period && (period.salarySet || period.baseSalary > 0)) {
        const cachedConfig = monthlySalaryConfigs[monthKey];
        const effectiveSource = period.salarySource || cachedConfig?.source || 'Empleo Principal (Nómina)';
        const effectivePayDay = period.salaryPayDay || cachedConfig?.payDay || 30;
        setSalaries([
          {
            id: 'sal-1',
            source: effectiveSource,
            amount: period.baseSalary,
            payDay: effectivePayDay
          }
        ]);
        setMonthlySalaryConfigs(prev => ({
          ...prev,
          [monthKey]: {
            amount: period.baseSalary,
            source: effectiveSource,
            payDay: effectivePayDay
          }
        }));
      }
    });

    // 4. Abonos a Tarjetas (preservando tipo de origen Reembolso de Comercio / Abono de Banco)
    SupabaseDataService.getCardPayments(monthKey).then(cloudPayments => {
      if (cloudPayments && cloudPayments.length > 0) {
        const healedPayments = reconcileLegacyAmexPayments(cloudPayments);
        setCardPayments(prev => {
          const localThisMonth = prev.filter(p => p.paymentDate.startsWith(monthKey));
          const enrichedCloud: CardPayment[] = healedPayments.map((cp, idx) => {
            const localMatch = localThisMonth.find(lp =>
              (lp.id && cp.id && lp.id === cp.id) ||
              (lp.paymentMethodId === cp.paymentMethodId && Math.abs(lp.amountPaid - cp.amountPaid) < 0.01 && lp.paymentDate === cp.paymentDate)
            );
            return {
              ...localMatch,
              ...cp,
              id: cp.id || localMatch?.id || `cp-${monthKey}-${idx}`,
              paymentMethodId: cp.paymentMethodId,
              amountPaid: cp.amountPaid,
              paymentDate: cp.paymentDate,
              sourceType: cp.sourceType !== 'DEBIT_ACCOUNT' && cp.sourceType ? cp.sourceType : (localMatch?.sourceType || 'DEBIT_ACCOUNT'),
              itfAmount: (cp.itfAmount !== undefined && cp.itfAmount !== null) ? cp.itfAmount : (localMatch?.itfAmount ?? 0),
              currency: cp.currency || localMatch?.currency || 'PEN',
              originalAmount: cp.originalAmount !== undefined ? cp.originalAmount : (localMatch?.originalAmount ?? cp.amountPaid),
              exchangeRate: cp.exchangeRate !== undefined ? cp.exchangeRate : (localMatch?.exchangeRate ?? 1.0),
              amountPen: cp.amountPen !== undefined ? cp.amountPen : (localMatch?.amountPen ?? cp.amountPaid),
              targetMonth: cp.targetMonth || localMatch?.targetMonth,
              notes: cp.notes !== undefined ? (cp.notes || undefined) : localMatch?.notes
            };
          });
          const localFiltered = prev.filter(p => !p.paymentDate.startsWith(monthKey));
          return [...localFiltered, ...enrichedCloud];
        });
      }
    });
  }, [monthKey, currentUser, currentYear, currentMonth, reloadNonce]);

  // Carga única del HISTORIAL COMPLETO (una vez por sesión autenticada). El resto
  // de la app trabaja mes a mes, pero las vistas consolidadas (Anual / Analítica)
  // necesitan todos los movimientos reales para derivar el flujo de cada mes en
  // lugar de datos fijos. Traemos transacciones, ingresos extra y abonos a tarjeta
  // de todo el historial y los fusionamos sin duplicar con lo ya cargado.
  const didLoadAllHistoryRef = useRef(false);
  useEffect(() => {
    if (!currentUser || didLoadAllHistoryRef.current) return;
    didLoadAllHistoryRef.current = true;

    SupabaseDataService.getAllTransactions().then(allTxs => {
      if (allTxs && allTxs.length > 0) {
        setTransactions(prev => deduplicateTransactions([...allTxs, ...prev]));
      }
    });

    SupabaseDataService.getAllOtherIncomes().then(grouped => {
      if (grouped) {
        setExtraIncomes(prev => {
          const merged = { ...prev };
          Object.entries(grouped).forEach(([k, list]) => {
            const byId = new Map((merged[k] || []).map(i => [i.id, i]));
            list.forEach(i => byId.set(i.id, i));
            merged[k] = Array.from(byId.values());
          });
          return merged;
        });
      }
    });

    SupabaseDataService.getAllCardPayments().then(allPayments => {
      if (allPayments && allPayments.length > 0) {
        const healedPayments = reconcileLegacyAmexPayments(allPayments);
        setCardPayments(prev => {
          const keyOf = (p: CardPayment) => p.id || `${p.paymentMethodId}_${p.amountPaid}_${p.paymentDate}`;
          const byKey = new Map<string, CardPayment>();
          prev.forEach(p => byKey.set(keyOf(p), p));
          healedPayments.forEach(cp => {
            const local = byKey.get(keyOf(cp)) || prev.find(lp =>
              (lp.id && cp.id && lp.id === cp.id) ||
              (lp.paymentMethodId === cp.paymentMethodId && Math.abs(lp.amountPaid - cp.amountPaid) < 0.01 && lp.paymentDate === cp.paymentDate)
            );
            byKey.set(keyOf(cp), {
              ...local,
              ...cp,
              id: cp.id || local?.id,
              paymentMethodId: cp.paymentMethodId,
              amountPaid: cp.amountPaid,
              paymentDate: cp.paymentDate,
              // Conservamos el origen especializado (Reembolso / Abono banco) si el
              // registro en la nube todavía lo trae como el genérico DEBIT_ACCOUNT.
              sourceType: (cp.sourceType && cp.sourceType !== 'DEBIT_ACCOUNT')
                ? cp.sourceType
                : (local?.sourceType || 'DEBIT_ACCOUNT'),
              itfAmount: (cp.itfAmount !== undefined && cp.itfAmount !== null) ? cp.itfAmount : (local?.itfAmount ?? 0),
              currency: cp.currency || local?.currency || 'PEN',
              originalAmount: cp.originalAmount !== undefined ? cp.originalAmount : (local?.originalAmount ?? cp.amountPaid),
              exchangeRate: cp.exchangeRate !== undefined ? cp.exchangeRate : (local?.exchangeRate ?? 1.0),
              amountPen: cp.amountPen !== undefined ? cp.amountPen : (local?.amountPen ?? cp.amountPaid),
              targetMonth: cp.targetMonth || local?.targetMonth,
              notes: cp.notes !== undefined ? (cp.notes || undefined) : local?.notes
            });
          });
          return Array.from(byKey.values());
        });
      }
      if (allPayments) setAreCardPaymentsSynced(true);
    });

    // Periodos mensuales completos: saldo inicial y sueldo base de TODOS los meses.
    // Con esto las barras de ingreso de la evolución y el ancla de saldo inicial del
    // simulador reflejan cada mes sin necesidad de navegar hasta él. Las ediciones
    // locales del usuario (prev) prevalecen sobre lo recién traído.
    SupabaseDataService.getAllMonthlyPeriods().then(periods => {
      if (!periods) return;
      setInitialDebitBalances(prev => {
        const fromCloud: Record<string, number> = {};
        Object.entries(periods).forEach(([k, v]) => {
          if (v.hasDebitOverride || v.initialDebitBalance > 0) fromCloud[k] = v.initialDebitBalance;
        });
        return { ...fromCloud, ...prev };
      });
      setMonthlySalaries(prev => {
        const fromCloud: Record<string, number> = {};
        Object.entries(periods).forEach(([k, v]) => {
          if (v.salarySet || v.baseSalary > 0) fromCloud[k] = v.baseSalary;
        });
        return { ...fromCloud, ...prev };
      });
      setMonthlySalaryConfigs(prev => {
        const fromCloud: Record<string, { amount: number; source: string; payDay: number }> = {};
        Object.entries(periods).forEach(([k, v]) => {
          if (v.salarySet || v.baseSalary > 0) {
            fromCloud[k] = {
              amount: v.baseSalary,
              source: v.salarySource || 'Empleo Principal (Nómina)',
              payDay: v.salaryPayDay || 30
            };
          }
        });
        return { ...fromCloud, ...prev };
      });
    });
  }, [currentUser, setTransactions, setExtraIncomes, setCardPayments, reloadNonce]);

  // Recarga de datos desde la nube (pull-to-refresh) SIN recargar la pagina:
  // actualiza todos los datos directamente en una sola ronda de peticiones sin duplicados.
  const reloadData = async () => {
    setIsRefreshingData(true);
    didLoadAllHistoryRef.current = false;

    try {
      await Promise.allSettled([
        SupabaseDataService.getPaymentMethods().then(methods => {
          if (methods && methods.length > 0) {
            setPaymentMethods(prev => methods.map(m => {
              const known = prev.find(p => p.id === m.id);
              return { ...m, initialDebt: m.initialDebt ?? known?.initialDebt ?? 0 };
            }));
          }
        }),
        SupabaseDataService.getReceivables().then(recs => {
          if (recs && recs.length > 0) setReceivables(recs);
          if (recs) setAreReceivablesSynced(true);
        }),
        SupabaseDataService.getPayables().then(pays => {
          if (pays && pays.length > 0) setPayables(pays);
        }),
        SupabaseDataService.getCategories().then(cats => {
          if (cats && cats.length > 0) setCategories(cats);
        }),
        SupabaseDataService.getTransactions(monthKey).then(cloudTxs => {
          if (cloudTxs && cloudTxs.length > 0) {
            setTransactions(prev => deduplicateTransactions([...prev, ...cloudTxs]));
          }
        }),
        SupabaseDataService.getOtherIncomes(monthKey).then(cloudIncomes => {
          if (cloudIncomes && cloudIncomes.length > 0) {
            setExtraIncomes(prev => ({ ...prev, [monthKey]: cloudIncomes }));
          }
        }),
        SupabaseDataService.getMonthlyPeriod(currentYear, currentMonth).then(period => {
          if (period && (period.hasDebitOverride || period.initialDebitBalance > 0)) {
            setInitialDebitBalances(prev => ({ ...prev, [monthKey]: period.initialDebitBalance }));
          }
          if (period && (period.salarySet || period.baseSalary > 0)) {
            const cachedConfig = monthlySalaryConfigs[monthKey];
            const effectiveSource = period.salarySource || cachedConfig?.source || 'Empleo Principal (Nómina)';
            const effectivePayDay = period.salaryPayDay || cachedConfig?.payDay || 30;
            setSalaries([
              {
                id: 'sal-1',
                source: effectiveSource,
                amount: period.baseSalary,
                payDay: effectivePayDay
              }
            ]);
            setMonthlySalaryConfigs(prev => ({
              ...prev,
              [monthKey]: {
                amount: period.baseSalary,
                source: effectiveSource,
                payDay: effectivePayDay
              }
            }));
          }
        }),
        SupabaseDataService.getCardPayments(monthKey).then(cloudPayments => {
          if (cloudPayments && cloudPayments.length > 0) {
            const healedPayments = reconcileLegacyAmexPayments(cloudPayments);
            setCardPayments(prev => {
              const localThisMonth = prev.filter(p => p.paymentDate.startsWith(monthKey));
              const enrichedCloud: CardPayment[] = healedPayments.map((cp, idx) => {
                const localMatch = localThisMonth.find(lp =>
                  (lp.id && cp.id && lp.id === cp.id) ||
                  (lp.paymentMethodId === cp.paymentMethodId && Math.abs(lp.amountPaid - cp.amountPaid) < 0.01 && lp.paymentDate === cp.paymentDate)
                );
                return {
                  ...localMatch,
                  ...cp,
                  id: cp.id || localMatch?.id || `cp-${monthKey}-${idx}`,
                  paymentMethodId: cp.paymentMethodId,
                  amountPaid: cp.amountPaid,
                  paymentDate: cp.paymentDate,
                  sourceType: cp.sourceType !== 'DEBIT_ACCOUNT' && cp.sourceType ? cp.sourceType : (localMatch?.sourceType || 'DEBIT_ACCOUNT'),
                  itfAmount: (cp.itfAmount !== undefined && cp.itfAmount !== null) ? cp.itfAmount : (localMatch?.itfAmount ?? 0),
                  currency: cp.currency || localMatch?.currency || 'PEN',
                  originalAmount: cp.originalAmount !== undefined ? cp.originalAmount : (localMatch?.originalAmount ?? cp.amountPaid),
                  exchangeRate: cp.exchangeRate !== undefined ? cp.exchangeRate : (localMatch?.exchangeRate ?? 1.0),
                  amountPen: cp.amountPen !== undefined ? cp.amountPen : (localMatch?.amountPen ?? cp.amountPaid),
                  targetMonth: cp.targetMonth || localMatch?.targetMonth,
                  notes: cp.notes !== undefined ? (cp.notes || undefined) : localMatch?.notes
                };
              });
              const localFiltered = prev.filter(p => !p.paymentDate.startsWith(monthKey));
              return [...localFiltered, ...enrichedCloud];
            });
          }
        }),
        SupabaseDataService.getAllTransactions().then(allTxs => {
          if (allTxs && allTxs.length > 0) {
            setTransactions(prev => deduplicateTransactions([...allTxs, ...prev]));
          }
        }),
        SupabaseDataService.getAllOtherIncomes().then(grouped => {
          if (grouped) {
            setExtraIncomes(prev => {
              const merged = { ...prev };
              Object.entries(grouped).forEach(([k, list]) => {
                const byId = new Map((merged[k] || []).map(i => [i.id, i]));
                list.forEach(i => byId.set(i.id, i));
                merged[k] = Array.from(byId.values());
              });
              return merged;
            });
          }
        }),
        SupabaseDataService.getAllCardPayments().then(allPayments => {
          if (allPayments && allPayments.length > 0) {
            const healedPayments = reconcileLegacyAmexPayments(allPayments);
            setCardPayments(prev => {
              const keyOf = (p: CardPayment) => p.id || `${p.paymentMethodId}_${p.amountPaid}_${p.paymentDate}`;
              const byKey = new Map<string, CardPayment>();
              prev.forEach(p => byKey.set(keyOf(p), p));
              healedPayments.forEach(cp => {
                const local = byKey.get(keyOf(cp)) || prev.find(lp =>
                  (lp.id && cp.id && lp.id === cp.id) ||
                  (lp.paymentMethodId === cp.paymentMethodId && Math.abs(lp.amountPaid - cp.amountPaid) < 0.01 && lp.paymentDate === cp.paymentDate)
                );
                byKey.set(keyOf(cp), {
                  ...local,
                  ...cp,
                  id: cp.id || local?.id,
                  paymentMethodId: cp.paymentMethodId,
                  amountPaid: cp.amountPaid,
                  paymentDate: cp.paymentDate,
                  sourceType: (cp.sourceType && cp.sourceType !== 'DEBIT_ACCOUNT') ? cp.sourceType : (local?.sourceType || 'DEBIT_ACCOUNT'),
                  itfAmount: (cp.itfAmount !== undefined && cp.itfAmount !== null) ? cp.itfAmount : (local?.itfAmount ?? 0),
                  currency: cp.currency || local?.currency || 'PEN',
                  originalAmount: cp.originalAmount !== undefined ? cp.originalAmount : (local?.originalAmount ?? cp.amountPaid),
                  exchangeRate: cp.exchangeRate !== undefined ? cp.exchangeRate : (local?.exchangeRate ?? 1.0),
                  amountPen: cp.amountPen !== undefined ? cp.amountPen : (local?.amountPen ?? cp.amountPaid),
                  targetMonth: cp.targetMonth || local?.targetMonth,
                  notes: cp.notes !== undefined ? (cp.notes || undefined) : local?.notes
                });
              });
              return Array.from(byKey.values());
            });
          }
          if (allPayments) setAreCardPaymentsSynced(true);
        }),
        SupabaseDataService.getAllMonthlyPeriods().then(periods => {
          if (!periods) return;
          setInitialDebitBalances(prev => {
            const fromCloud: Record<string, number> = {};
            Object.entries(periods).forEach(([k, v]) => {
              if (v.hasDebitOverride || v.initialDebitBalance > 0) fromCloud[k] = v.initialDebitBalance;
            });
            return { ...fromCloud, ...prev };
          });
          setMonthlySalaries(prev => {
            const fromCloud: Record<string, number> = {};
            Object.entries(periods).forEach(([k, v]) => {
              if (v.salarySet || v.baseSalary > 0) fromCloud[k] = v.baseSalary;
            });
            return { ...fromCloud, ...prev };
          });
          setMonthlySalaryConfigs(prev => {
            const fromCloud: Record<string, { amount: number; source: string; payDay: number }> = {};
            Object.entries(periods).forEach(([k, v]) => {
              if (v.salarySet || v.baseSalary > 0) {
                fromCloud[k] = {
                  amount: v.baseSalary,
                  source: v.salarySource || 'Empleo Principal (Nómina)',
                  payDay: v.salaryPayDay || 30
                };
              }
            });
            return { ...fromCloud, ...prev };
          });
        })
      ]);
    } finally {
      setIsRefreshingData(false);
    }
  };

  // ==============================================================================
  // CADENA DE SALDOS DE DÉBITO (ARRASTRE AUTOMÁTICO MES A MES)
  // El saldo inicial de cada mes se arrastra del cierre proyectado del mes anterior.
  // `initialDebitBalances` guarda SOLO overrides explícitos del usuario, que anclan
  // ese mes y cortan el recálculo hacia atrás. El resto se deriva.
  // ==============================================================================
  // Amortización inteligente y cobertura real de cuotas/estados de cuenta de tarjeta
  const cardAmortization = useMemo<CardAmortizationSchedule>(() => {
    return computeCardBillingAmortization({
      transactions,
      cardPayments,
      paymentMethods
    });
  }, [transactions, cardPayments, paymentMethods]);

  // Reparación de prepagos huérfanos en compras en cuotas: si una cuota conserva la
  // nota de un prepago cuyo abono ya no existe, se le devuelve lo que ese prepago le
  // descontó. Solo corre con TODO el historial de abonos cargado; con una carga
  // parcial confundiría prepagos vigentes con huérfanos y los revertiría.
  useEffect(() => {
    if (transactions.length === 0 || !areCardPaymentsSynced) return;

    const existingPaymentIds = new Set(cardPayments.map(p => (p.id || '').toLowerCase()).filter(Boolean));

    // Planes con algún prepago vigente (para notas antiguas sin id de abono)
    const activePrepaymentPlanIds = new Set<string>();
    cardPayments.forEach(p => {
      if (p.targetMonth?.startsWith('INSTALLMENT_PLAN:')) {
        activePrepaymentPlanIds.add(p.targetMonth.replace('INSTALLMENT_PLAN:', ''));
      }
      if (typeof p.notes === 'string' && p.notes.includes('[prepago:')) {
        const match = p.notes.match(/\[target:INSTALLMENT_PLAN:([^\]]+)\]/);
        if (match) activePrepaymentPlanIds.add(match[1]);
      }
    });

    let hasChanges = false;
    const healed = transactions.map(t => {
      if (!isInstallmentTx(t) || !(t.notes || '').includes('[prepago:')) return t;
      const planId = getInstallmentPlanId(t, transactions);
      const restored = healOrphanPrepaymentTags(t, existingPaymentIds, activePrepaymentPlanIds.has(planId));
      if (!restored) return t;
      hasChanges = true;
      SupabaseDataService.updateTransaction(restored);
      return restored;
    });

    if (hasChanges) {
      setTransactions(healed);
    }
  }, [transactions, cardPayments, areCardPaymentsSynced, setTransactions]);

  // Sincronizar nómina activa si existe un sueldo registrado/propagado para este mes
  useEffect(() => {
    const knownSalary = monthlySalaries[monthKey];
    const knownConfig = monthlySalaryConfigs[monthKey];
    if (knownSalary !== undefined && knownSalary >= 0) {
      const currentAmt = salaries[0]?.amount || 0;
      const currentSrc = salaries[0]?.source || '';
      const currentDay = salaries[0]?.payDay || 30;
      const targetSrc = knownConfig?.source || currentSrc || 'Empleo Principal (Nómina)';
      const targetDay = knownConfig?.payDay || currentDay;

      if (
        Math.abs(currentAmt - knownSalary) > 0.001 ||
        (knownConfig?.source && currentSrc !== targetSrc) ||
        (knownConfig?.payDay && currentDay !== targetDay)
      ) {
        setSalaries([
          {
            id: salaries[0]?.id || 'sal-1',
            source: targetSrc,
            amount: knownSalary,
            payDay: targetDay
          }
        ]);
      }
    }
  }, [monthKey, monthlySalaries, monthlySalaryConfigs, salaries, setSalaries]);

  const primaryPayDay = salaries[0]?.payDay ?? 30;
  // Hoy real (independiente del mes que se esté viendo): los pagos de tarjeta y el
  // faltante antes del sueldo se evalúan siempre desde aquí.
  const realTodayStr = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`;
  const realTodayKey = realTodayStr.slice(0, 7);
  const debitChain = useMemo(() => computeMonthlyDebitChain({
    overrides: initialDebitBalances,
    transactions,
    extraIncomes,
    cardPayments,
    receivables,
    payables,
    paymentMethods,
    monthlySalaries,
    currentSalaryTotal: totalSalaryAmount,
    primaryPayDay,
    extraKeys: [monthKey, realTodayKey]
  }), [initialDebitBalances, transactions, extraIncomes, cardPayments, receivables, payables, paymentMethods, monthlySalaries, totalSalaryAmount, primaryPayDay, monthKey, realTodayKey]);

  // Saldo inicial efectivo del mes visible: override explícito → arrastre → 0.
  const initialDebitForMonth = (monthKey in initialDebitBalances)
    ? initialDebitBalances[monthKey]
    : (debitChain[monthKey]?.initial ?? 0);
  // ¿El saldo inicial es automático (arrastrado) y no un override manual?
  const isInitialDebitAuto = !(monthKey in initialDebitBalances) && debitChain[monthKey] != null;

  // Préstamos con algún abono fechado en el mes visible. Cada abono se cuenta una
  // sola vez, en el mes de su fecha de cobro, así no se duplica con lo ya arrastrado
  // en el saldo inicial y coincide con lo que muestra Movimientos.
  const monthReceivables = useMemo(
    () => receivables.filter(r => getReceivableCollectionEntries(r).some(e => e.date.startsWith(monthKey))),
    [receivables, monthKey]
  );

  const budget = useMemo(() => ({
    year: currentYear,
    month: currentMonth,
    baseSalary: totalSalaryAmount,
    salaries,
    initialDebitBalance: initialDebitForMonth,
    otherIncomes: currentOtherIncomes
  }), [currentYear, currentMonth, totalSalaryAmount, salaries, initialDebitForMonth, currentOtherIncomes]);

  // Conciliación bancaria (estado del estado de cuenta e importación de faltantes)
  const {
    isParsingStatement,
    reconciliationSummary,
    setReconciliationSummary,
    reconciliationFilter,
    setReconciliationFilter,
    statementFileName,
    setStatementFileName,
    handleStatementFileUpload,
    handleImportStatementItem,
    handleImportAllUnmatched
  } = useReconciliation({
    monthKey,
    categories,
    paymentMethods,
    allTransactions: transactions,
    setTransactions
  });

  // ==============================================================================
  // CÁLCULOS ESPECÍFICOS DE SALDO DÉBITO (FÓRMULA P9 DEL EXCEL REPLICADA AL 100%)
  // ==============================================================================
  const debitStats = useMemo(() => {
    const debitMethodIds = paymentMethods.filter(p => p.type === 'debit' || p.type === 'cash').map(p => p.id);
    const debitCardPayments = cardPayments
      .filter(p => p.paymentDate.startsWith(monthKey) && p.sourceType !== 'MERCHANT_REFUND' && p.sourceType !== 'BANK_CREDIT' && p.sourceType !== 'USD_SAVINGS_ACCOUNT');
    const sumCardPayments = (list: CardPayment[]) => list.reduce((acc, curr) => {
      const nominalAmt = curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid;
      const penAmt = curr.amountPen !== undefined
        ? curr.amountPen
        : (curr.currency === 'USD' && curr.exchangeRate ? Math.round(nominalAmt * curr.exchangeRate * 100) / 100 : curr.amountPaid);
      const itf = curr.itfAmount || 0;
      return acc + penAmt + itf;
    }, 0);
    const cardPaymentsThisMonthTotal = sumCardPayments(debitCardPayments);
    // Solo los abonos con fecha hasta hoy ya salieron de la cuenta
    const cardPaymentsPaidToday = sumCardPayments(debitCardPayments.filter(p => p.paymentDate <= currentDateStr));

    const base = calculateCurrentDebitBalance(
      initialDebitForMonth,
      salaries,
      currentOtherIncomes,
      monthReceivables,
      currentMonthTransactions,
      debitMethodIds,
      cardPaymentsThisMonthTotal,
      currentDateStr,
      payables,
      cardPaymentsPaidToday
    );

    // Deudas propias que vencen en el mes visible y aún no se pagan: se restan del
    // saldo PROYECTADO a fin de mes (es un compromiso que saldrás), no del saldo de
    // hoy (ese dinero sigue en cuenta hasta que efectivamente pagues). Se usa el
    // saldo pendiente, así lo ya abonado no se descuenta dos veces.
    const scheduledDebtDueThisMonth = payables
      .filter(p => {
        if (p.status === 'PAID') return false;
        const due = (p.dueDate || '');
        if (due.startsWith(monthKey)) return true;
        if (!isPastMonth && due.length >= 7 && due < monthKey && isCurrentActiveMonth) return true;
        return false;
      })
      .reduce((acc, p) => {
        const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
        const pen = p.currency === 'USD' ? rem * (p.exchangeRate || FALLBACK_USD_PEN_RATE) : rem;
        return acc + Math.max(0, pen);
      }, 0);

    // Cuotas/estados de cuenta de TARJETA que vencen ESTE mes (por fecha de vencimiento
    // bancaria), netos de reembolsos y de lo ya abonado en el mes o anticipadamente.
    const creditCardIds = paymentMethods.filter(p => p.type === 'credit').map(p => p.id);
    const cardBillsDueThisMonth = transactions
      .filter(t => creditCardIds.includes(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(monthKey))
      .reduce((acc, t) => acc + (t.isRefund ? -Math.abs(t.amountPen) : t.amountPen), 0);
    const unpaidCardBillsDueThisMonth = isPastMonth
      ? 0
      : (cardAmortization.unpaidTotalPenByMonth?.get(monthKey) ?? cardAmortization.unpaidPenByMonth.get(monthKey) ?? 0);
    const unpaidCardBillsPenOnly = isPastMonth ? 0 : (cardAmortization.unpaidPenByMonth.get(monthKey) || 0);
    const unpaidCardBillsUsdOnly = isPastMonth ? 0 : (cardAmortization.unpaidUsdByMonth.get(monthKey) || 0);
    const unpaidCardBillsUsdInPen = isPastMonth ? 0 : (cardAmortization.unpaidUsdInPenByMonth?.get(monthKey) || 0);
    // Parte de lo que vence este mes que ya está en un estado de cuenta cerrado
    const unpaidCardBillsBilled = isPastMonth ? 0 : Math.min(unpaidCardBillsDueThisMonth, cardAmortization.unpaidBilledTotalPenByMonth?.get(monthKey) || 0);
    const cardPaidInAdvanceThisMonth = cardAmortization.paidInAdvanceByMonth.get(monthKey) || 0;

    // El saldo PROYECTADO a fin de mes se toma del CIERRE de la cadena de arrastre
    // (misma fuente que alimenta el "saldo base" del mes siguiente), para que lo que
    // ve el usuario sea EXACTAMENTE lo que se arrastra: proyección y arrastre cuadran
    // entre meses. La cadena ya resta los compromisos (deudas programadas + cuotas de
    // tarjeta por vencer) de los meses en curso/futuros. Fallback al cálculo directo si
    // el mes aún no está en la cadena.
    const chainClosing = debitChain[monthKey]?.closing;
    const projectedDebitBalanceMonthEnd = chainClosing != null
      ? chainClosing
      : Math.round((base.projectedDebitBalanceMonthEnd - scheduledDebtDueThisMonth - unpaidCardBillsDueThisMonth) * 100) / 100;

    return {
      ...base,
      projectedDebitBalanceMonthEnd,
      scheduledDebtDueThisMonth: Math.round(scheduledDebtDueThisMonth * 100) / 100,
      cardBillsDueThisMonth: Math.round(Math.max(0, cardBillsDueThisMonth) * 100) / 100,
      unpaidCardBillsDueThisMonth: Math.round(unpaidCardBillsDueThisMonth * 100) / 100,
      unpaidCardBillsPenOnly: Math.round(unpaidCardBillsPenOnly * 100) / 100,
      unpaidCardBillsUsdOnly: Math.round(unpaidCardBillsUsdOnly * 100) / 100,
      unpaidCardBillsUsdInPen: Math.round(unpaidCardBillsUsdInPen * 100) / 100,
      unpaidCardBillsBilled: Math.round(unpaidCardBillsBilled * 100) / 100,
      cardPaidInAdvanceThisMonth: Math.round(cardPaidInAdvanceThisMonth * 100) / 100
    };
  }, [initialDebitForMonth, salaries, currentOtherIncomes, monthReceivables, currentMonthTransactions, transactions, paymentMethods, cardPayments, monthKey, currentDateStr, payables, isPastMonth, debitChain, cardAmortization]);

  // Saldo débito de HOY real. Si el mes visible es el actual coincide con debitStats;
  // si se está viendo otro mes, se recalcula para el mes en curso con la misma fórmula,
  // así el aviso de pagos de tarjeta no cambia según el mes que tengas abierto.
  const realTodayDebitBalance = useMemo(() => {
    if (isCurrentActiveMonth) return debitStats.currentDebitBalanceToday;
    const debitMethodIds = paymentMethods.filter(p => p.type === 'debit' || p.type === 'cash').map(p => p.id);
    const monthCardPayments = cardPayments
      .filter(p => p.paymentDate.startsWith(realTodayKey) && p.sourceType !== 'MERCHANT_REFUND' && p.sourceType !== 'BANK_CREDIT' && p.sourceType !== 'USD_SAVINGS_ACCOUNT');
    const sumCardPayments = (list: CardPayment[]) => list.reduce((acc, curr) => {
      const nominalAmt = curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid;
      const penAmt = curr.amountPen !== undefined
        ? curr.amountPen
        : (curr.currency === 'USD' && curr.exchangeRate ? Math.round(nominalAmt * curr.exchangeRate * 100) / 100 : curr.amountPaid);
      return acc + penAmt + (curr.itfAmount || 0);
    }, 0);
    const initial = (realTodayKey in initialDebitBalances)
      ? initialDebitBalances[realTodayKey]
      : (debitChain[realTodayKey]?.initial ?? 0);
    const salaryAmt = Object.prototype.hasOwnProperty.call(monthlySalaries, realTodayKey) ? monthlySalaries[realTodayKey] : totalSalaryAmount;
    const res = calculateCurrentDebitBalance(
      initial,
      [{ id: 'real-today-salary', source: 'salary', amount: salaryAmt, payDay: primaryPayDay }],
      extraIncomes[realTodayKey] || [],
      receivables.filter(r => getReceivableCollectionEntries(r).some(e => e.date.startsWith(realTodayKey))),
      transactions.filter(t => (t.date || '').startsWith(realTodayKey)),
      debitMethodIds,
      sumCardPayments(monthCardPayments),
      realTodayStr,
      payables,
      sumCardPayments(monthCardPayments.filter(p => p.paymentDate <= realTodayStr))
    );
    return res.currentDebitBalanceToday;
  }, [isCurrentActiveMonth, debitStats.currentDebitBalanceToday, paymentMethods, cardPayments, realTodayKey, realTodayStr, initialDebitBalances, debitChain, monthlySalaries, totalSalaryAmount, primaryPayDay, extraIncomes, receivables, transactions, payables]);

  // Saldo de cierre del mes anterior, tomado de la cadena de saldos (mismo cálculo
  // que alimenta el arrastre automático). Sirve al modal "Ajustar Saldo" como
  // referencia cuando el usuario quiere fijar un override manual. Ya viene redondeado.
  const prevMonthClosingBalance = useMemo(() => {
    let pYear = currentYear;
    let pMonth = currentMonth - 1;
    if (pMonth < 1) {
      pMonth = 12;
      pYear -= 1;
    }
    const pKey = `${pYear}-${pMonth.toString().padStart(2, '0')}`;
    const link = debitChain[pKey];
    if (!link) return null;
    return {
      monthKey: pKey,
      monthName: MONTH_NAMES[pMonth],
      amount: link.closing
    };
  }, [currentYear, currentMonth, debitChain]);

  // Comparativa real dinámica de gasto entre el mes actual y el mes anterior para el panel del Dashboard
  const monthlyComparison = useMemo(() => {
    let pYear = currentYear;
    let pMonth = currentMonth - 1;
    if (pMonth < 1) {
      pMonth = 12;
      pYear -= 1;
    }
    const pKey = `${pYear}-${pMonth.toString().padStart(2, '0')}`;

    const prevTxs = transactions.filter(t => t.date.startsWith(pKey));
    const prevNetExpense = prevTxs.reduce((sum, t) => sum + (t.isRefund ? -Math.abs(t.amountPen || 0) : (t.amountPen || 0)), 0);
    const currNetExpense = currentMonthTransactions.reduce((sum, t) => sum + (t.isRefund ? -Math.abs(t.amountPen || 0) : (t.amountPen || 0)), 0);

    const prevExpense = Math.max(0, prevNetExpense);
    const currExpense = Math.max(0, currNetExpense);

    const maxExp = Math.max(prevExpense, currExpense, 1);
    const prevPercent = prevExpense > 0 ? (prevExpense / maxExp) * 100 : 0;
    const currPercent = currExpense > 0 ? (currExpense / maxExp) * 100 : 0;

    let variationPct = 0;
    let variationStr = '0.0%';
    let isReduction = true;

    if (prevExpense === 0) {
      if (currExpense > 0) {
        variationStr = '+100%';
        isReduction = false;
      } else {
        variationStr = '0.0%';
        isReduction = true;
      }
    } else {
      const diff = currExpense - prevExpense;
      variationPct = (diff / prevExpense) * 100;
      variationStr = `${variationPct > 0 ? '+' : ''}${variationPct.toFixed(1)}%`;
      isReduction = variationPct <= 0;
    }

    const differential = Math.abs(currExpense - prevExpense);

    return {
      prevMonthLabel: `${MONTH_NAMES[pMonth]} ${pYear}`,
      prevExpense,
      prevPercent,
      currMonthLabel: `${MONTH_NAMES[currentMonth]} ${currentYear}`,
      currExpense,
      currPercent,
      variationStr,
      isReduction,
      differential
    };
  }, [currentYear, currentMonth, currentMonthTransactions, transactions]);

  // Diagnóstico financiero mensual (unificado con el motor de amortización de tarjetas)
  const diagnostic = useMemo(() => {
    return calculateMonthlyDiagnostic(
      budget,
      currentMonthTransactions,
      monthReceivables,
      transactions,
      payables,
      cardPayments,
      paymentMethods,
      isPastMonth,
      cardAmortization
    );
  }, [budget, currentMonthTransactions, monthReceivables, transactions, payables, cardPayments, paymentMethods, isPastMonth, cardAmortization]);

  // Resumen de deuda por tarjeta
  const cardDebtSummary = useMemo(() => {
    return calculateCardsDebtSummary(
      paymentMethods,
      currentMonthTransactions,
      transactions,
      cardPayments,
      currentYear,
      currentMonth
    );
  }, [paymentMethods, currentMonthTransactions, transactions, cardPayments, currentYear, currentMonth]);

  // Plan de pagos de tarjeta FORWARD-LOOKING (sincronizado con cardAmortization):
  // Para cada tarjeta calcula su PRÓXIMO pago real utilizando los ciclos pendientes netos
  // ya computados por el motor de amortización (respetando imputaciones targetMonth y
  // pagos adelantados).
  const rawCardPaymentPlan = useMemo(() => {
    const nowRef = new Date();
    const todayStr = `${nowRef.getFullYear()}-${(nowRef.getMonth() + 1).toString().padStart(2, '0')}-${nowRef.getDate().toString().padStart(2, '0')}`;
    const creditCards = paymentMethods.filter(p => p.type === 'credit' && p.isActive);

    return creditCards.map(card => {
      const summary = cardDebtSummary.find(c => c.paymentMethodId === card.id);
      const limit = card.creditLimit || 0;
      const totalUnpaid = summary && !summary.hasPositiveBalance 
        ? summary.totalAccumulatedDebt 
        : (card.initialDebt || 0);

      // Ciclos pendientes netos derivados por el motor de amortización
      const pendingCycles = cardAmortization.pendingCyclesByCard.get(card.id) || [];
      const nextCycle = pendingCycles.length > 0 ? pendingCycles[0] : null;

      // Tipo de cambio referencial para componente en USD del ciclo si existiera
      const latestUsdTx = transactions.find(t => {
        const resolved = resolvePaymentMethod(t, paymentMethods);
        return (resolved?.id === card.id || t.paymentMethodId === card.id) && t.currency === 'USD' && t.exchangeRate && t.exchangeRate > 0;
      });
      const usdRate = latestUsdTx?.exchangeRate || FALLBACK_USD_PEN_RATE;

      let nextDueDate: string | null = null;
      let nextDueAmount = 0;
      let nextDuePen = 0;
      let nextDueUsd = 0;
      let isOverdue = false;
      let nextDueIsBilled = false;

      if (nextCycle) {
        nextDueDate = nextCycle.dueDate;
        nextDuePen = nextCycle.unpaidPen;
        nextDueUsd = nextCycle.unpaidUsd;
        const cycleUsdPen = nextCycle.unpaidUsdInPen !== undefined ? nextCycle.unpaidUsdInPen : (nextCycle.unpaidUsd * usdRate);
        nextDueAmount = Math.round((nextCycle.unpaidPen + cycleUsdPen) * 100) / 100;
        isOverdue = nextDueDate < todayStr;
        nextDueIsBilled = !!nextCycle.isClosed;
      } else if (totalUnpaid > 0.005) {
        // Deuda inicial sin transacciones de ciclo asociadas
        nextDueDate = todayStr;
        nextDueAmount = Math.round(totalUnpaid * 100) / 100;
        nextDuePen = summary?.totalAccumulatedDebtPen ?? totalUnpaid;
        nextDueUsd = summary?.totalAccumulatedDebtUsd ?? 0;
        isOverdue = false;
        nextDueIsBilled = true;
      }

      // Próxima fecha de CORTE (distinta al vencimiento). El buró reporta tu saldo el
      // día del corte, así que bajar el saldo antes de esa fecha mejora tu utilización
      // reportada. Si hoy ya pasó el día de corte, el próximo corte es el mes siguiente.
      const closeDay = card.billingCloseDay || 0;
      let nextCloseDate: string | null = null;
      let scorePayByDate: string | null = null;
      if (closeDay > 0) {
        let cy = nowRef.getFullYear();
        let cm = nowRef.getMonth() + 1; // 1-12
        const closeThisMonth = getEffectiveBillingCloseDate(cy, cm, closeDay);
        if (todayStr > closeThisMonth.effectiveDate) {
          cm += 1;
          if (cm > 12) {
            cm = 1;
            cy += 1;
          }
        }
        const effectiveClose = getEffectiveBillingCloseDate(cy, cm, closeDay);
        nextCloseDate = effectiveClose.effectiveDate;
        // Sugerencia: abonar ~2 días antes del corte efectivo para que el pago alcance a procesar.
        const [clY, clM, clD] = nextCloseDate.split('-').map(Number);
        const sd = new Date(clY, clM - 1, clD, 12, 0, 0);
        sd.setDate(sd.getDate() - 2);
        scorePayByDate = `${sd.getFullYear()}-${(sd.getMonth() + 1).toString().padStart(2, '0')}-${sd.getDate().toString().padStart(2, '0')}`;
      }

      return {
        cardId: card.id,
        cardName: card.name,
        cardColor: card.color,
        billingCloseDay: card.billingCloseDay || 0,
        paymentDueDay: card.paymentDueDay || 0,
        limit,
        totalUnpaid: Math.round(totalUnpaid * 100) / 100,
        utilizationPct: limit > 0 ? Math.min(100, (totalUnpaid / limit) * 100) : 0,
        nextDueDate,
        nextDueAmount,
        nextDuePen,
        nextDueUsd,
        isOverdue,
        nextCloseDate,
        scorePayByDate,
        nextDueIsBilled
      };
    });
  }, [paymentMethods, cardDebtSummary, cardAmortization, transactions]);

  // Evaluación prospectiva de liquidez a la fecha exacta de vencimiento vs fecha de sueldo
  const cardsLiquidityAssessment = useMemo(() => {
    const allOtherIncomes = Object.values(extraIncomes).flat();
    return evaluateCardsLiquidityCoverage({
      paymentPlans: rawCardPaymentPlan,
      currentDebitBalanceToday: realTodayDebitBalance,
      projectedDebitBalanceMonthEnd: debitStats.projectedDebitBalanceMonthEnd,
      salaries,
      monthlySalaries,
      otherIncomes: currentOtherIncomes,
      allOtherIncomes,
      paymentMethods,
      payables,
      receivables,
      monthTransactions: currentMonthTransactions,
      allTransactions: transactions,
      currentDateStr: realTodayStr,
      currentYear: now.getFullYear(),
      currentMonth: now.getMonth() + 1
    });
  }, [
    rawCardPaymentPlan,
    realTodayDebitBalance,
    monthlySalaries,
    debitStats.projectedDebitBalanceMonthEnd,
    salaries,
    currentOtherIncomes,
    extraIncomes,
    paymentMethods,
    payables,
    receivables,
    currentMonthTransactions,
    transactions,
    realTodayStr
  ]);

  // Asesor de tarjeta: qué tarjeta conviene usar HOY para maximizar días sin
  // intereses, penalizando las de utilización alta (cuida el historial crediticio).
  // Usa la fecha real de hoy (la recomendación es para hoy, no para el mes visible).
  // Si se prevé un faltante antes del sueldo, evita las tarjetas que lo agrandarían.
  const cardAdvisor = useMemo(() => {
    const utilizationByCard: Record<string, number> = {};
    cardDebtSummary.forEach(c => {
      const pm = paymentMethods.find(p => p.id === c.paymentMethodId);
      const limit = pm?.creditLimit || 0;
      utilizationByCard[c.paymentMethodId] = limit > 0 && !c.hasPositiveBalance
        ? Math.min(100, (c.totalAccumulatedDebt / limit) * 100)
        : 0;
    });
    return getBestCardRecommendation(paymentMethods, new Date(), utilizationByCard, {
      gapEndDate: cardsLiquidityAssessment.gapSalaryDate
    });
  }, [paymentMethods, cardDebtSummary, cardsLiquidityAssessment.gapSalaryDate]);

  const cardPaymentPlan: CardPaymentPlanItem[] = useMemo(() => {
    return cardsLiquidityAssessment.items;
  }, [cardsLiquidityAssessment]);

  // Agrupación y Consolidación de Cuentas por Cobrar por Persona (Ficha de Deudor)
  // Agrupación y Consolidación de Mis Deudas por Acreedor (Ficha de Acreedor)
  // Pagos a Tarjetas Realizados en el Mes Activo (Comprobantes de Salida Bancaria)
  // Desglose de Gastos por Categoría
  const categoryBreakdown = useMemo(() => {
    const map = new Map<string, { category: typeof initialCategories[0]; total: number }>();
    currentMonthTransactions.forEach(t => {
      const cat = categories.find(c => c.id === t.categoryId) || categories[11];
      const existing = map.get(cat.id) || { category: cat, total: 0 };
      const net = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
      existing.total += net;
      map.set(cat.id, existing);
    });

    const items = Array.from(map.values())
      .filter(item => item.total > 0.005)
      .sort((a, b) => b.total - a.total);
    const totalSpent = items.reduce((acc, i) => acc + i.total, 0) || 1;

    return items.map(item => ({
      ...item,
      percentage: (item.total / totalSpent) * 100
    }));
  }, [currentMonthTransactions, categories]);

  // Desglose de Gastos por Categoría del AÑO completo (para la donut de la vista
  // Anual). Agrega todo el historial cargado del año visible, neto de reembolsos.
  const annualCategoryBreakdown = useMemo(() => {
    const yearPrefix = `${currentYear}-`;
    const map = new Map<string, { category: typeof initialCategories[0]; total: number }>();
    transactions.forEach(t => {
      if (!(t.date || '').startsWith(yearPrefix)) return;
      const cat = categories.find(c => c.id === t.categoryId) || categories[11];
      const existing = map.get(cat.id) || { category: cat, total: 0 };
      const net = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
      existing.total += net;
      map.set(cat.id, existing);
    });

    const items = Array.from(map.values()).filter(i => i.total > 0).sort((a, b) => b.total - a.total);
    const totalSpent = items.reduce((acc, i) => acc + i.total, 0) || 1;

    return items.map(item => ({
      ...item,
      percentage: (item.total / totalSpent) * 100
    }));
  }, [transactions, categories, currentYear]);

  // Total de Gastos Fijos del mes
  const fixedExpensesTotal = useMemo(() => {
    return currentMonthTransactions
      .filter(t => t.isFixedSubscription)
      .reduce((acc, curr) => acc + curr.amountPen, 0);
  }, [currentMonthTransactions]);

  // Pronóstico de Flujo de Caja a 3 o 6 Meses (Cashflow Forecasting IA)
  const forecastData = useMemo(() => {
    const fixedList = transactions.filter(t => t.isFixedSubscription && t.date.startsWith(monthKey));
    const variableTxs = currentMonthTransactions.filter(t => !t.isFixedSubscription);
    const variableSum = variableTxs.reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);
    const creditCardIds = paymentMethods.filter(p => p.type === 'credit').map(p => p.id);

    // Calcular promedio histórico real de gastos variables mensuales en base al historial
    const variableByMonth = new Map<string, number>();
    transactions.forEach(t => {
      if (!t.isFixedSubscription && t.date) {
        const ym = t.date.slice(0, 7);
        const net = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
        variableByMonth.set(ym, (variableByMonth.get(ym) || 0) + net);
      }
    });
    const pastMonthsVars = Array.from(variableByMonth.values()).filter(v => v > 0);
    const historicalMonthlyVariableAvg = pastMonthsVars.length > 0
      ? Math.round(pastMonthsVars.reduce((acc, v) => acc + v, 0) / pastMonthsVars.length * 100) / 100
      : (variableSum > 0 ? variableSum : 750);

    return AIIntelligenceService.generateCashflowForecast(
      currentYear,
      currentMonth,
      debitStats.projectedDebitBalanceMonthEnd,
      salaries,
      fixedList,
      historicalMonthlyVariableAvg,
      forecastHorizon,
      transactions,
      creditCardIds,
      extraIncomes,
      initialDebitBalances,
      payables,
      receivables,
      cardAmortization.unpaidTotalPenByMonth || cardAmortization.unpaidPenByMonth
    );
  }, [currentYear, currentMonth, debitStats.projectedDebitBalanceMonthEnd, salaries, transactions, currentMonthTransactions, monthKey, forecastHorizon, paymentMethods, extraIncomes, initialDebitBalances, payables, receivables, cardAmortization]);

  // Detección Inteligente de Anomalías y Cobros Duplicados (IA & NLP).
  // Cargos duplicados y picos se evalúan sobre el mes visible; las suscripciones
  // recurrentes necesitan ver varios meses, así que pasamos el historial completo.
  const rawAiAnomalies = useMemo(() => {
    return AIIntelligenceService.detectAnomalies(currentMonthTransactions, categories, transactions);
  }, [currentMonthTransactions, categories, transactions]);

  const aiAnomalies = useMemo(() => {
    return rawAiAnomalies.filter(a => !dismissedAnomalyIds.includes(a.id));
  }, [rawAiAnomalies, dismissedAnomalyIds]);

  // 1. Confirmar/Descartar anomalía y persistir solución de raíz en BD PostgreSQL (is_audit_confirmed + notas)
  const handleDismissAnomaly = (id: string) => {
    const anomaly = rawAiAnomalies.find(a => a.id === id) || aiAnomalies.find(a => a.id === id);
    const targetTxIds = anomaly?.relatedTransactionIds && anomaly.relatedTransactionIds.length > 0
      ? anomaly.relatedTransactionIds
      : (anomaly?.transactionId ? [anomaly.transactionId] : []);

    // Si la anomalía está vinculada a transacciones reales, confirmarlas a nivel raíz en base de datos
    if (targetTxIds.length > 0) {
      const txsToUpdate: Transaction[] = [];
      setTransactions(prev => prev.map(tx => {
        if (targetTxIds.includes(tx.id)) {
          const updated: Transaction = { ...tx, isAuditConfirmed: true };
          txsToUpdate.push(updated);
          return updated;
        }
        return tx;
      }));

      // Guardar de inmediato en PostgreSQL (Supabase) para cada transacción afectada
      for (const tx of txsToUpdate) {
        SupabaseDataService.updateTransaction(tx);
      }
    }

    // Persistir además el ID de la alerta en preferencias de usuario (PostgreSQL: profiles.preferences)
    setDismissedAnomalyIds(prev => {
      if (prev.includes(id)) return prev;
      const next = [...prev, id];
      AuthService.updateUserPreferences({ dismissedAnomalyIds: next });
      if (typeof window !== 'undefined') {
        try { localStorage.setItem('fintrack_dismissed_anomalies', JSON.stringify(next)); } catch {}
      }
      return next;
    });
  };

  // 2. Marcar todas las alertas activas como revisadas (solución raíz masiva en BD)
  const handleDismissAllAnomalies = (idsToDismiss: string[]) => {
    const allTargetTxIds = new Set<string>();

    idsToDismiss.forEach(id => {
      const anomaly = rawAiAnomalies.find(a => a.id === id) || aiAnomalies.find(a => a.id === id);
      if (anomaly?.relatedTransactionIds && anomaly.relatedTransactionIds.length > 0) {
        anomaly.relatedTransactionIds.forEach(tid => allTargetTxIds.add(tid));
      } else if (anomaly?.transactionId) {
        allTargetTxIds.add(anomaly.transactionId);
      }
    });

    if (allTargetTxIds.size > 0) {
      const txsToUpdate: Transaction[] = [];
      setTransactions(prev => prev.map(tx => {
        if (allTargetTxIds.has(tx.id)) {
          const updated: Transaction = { ...tx, isAuditConfirmed: true };
          txsToUpdate.push(updated);
          return updated;
        }
        return tx;
      }));

      for (const tx of txsToUpdate) {
        SupabaseDataService.updateTransaction(tx);
      }
    }

    setDismissedAnomalyIds(prev => {
      const next = Array.from(new Set([...prev, ...idsToDismiss]));
      AuthService.updateUserPreferences({ dismissedAnomalyIds: next });
      if (typeof window !== 'undefined') {
        try { localStorage.setItem('fintrack_dismissed_anomalies', JSON.stringify(next)); } catch {}
      }
      return next;
    });
  };

  // 3. Restaurar alertas descartadas: revierte isAuditConfirmed en BD y limpia preferencias
  const handleResetDismissedAnomalies = () => {
    const txsToRevert: Transaction[] = [];
    setTransactions(prev => prev.map(tx => {
      if (tx.isAuditConfirmed) {
        const reverted: Transaction = { ...tx, isAuditConfirmed: false };
        txsToRevert.push(reverted);
        return reverted;
      }
      return tx;
    }));

    for (const tx of txsToRevert) {
      SupabaseDataService.updateTransaction(tx);
    }

    setDismissedAnomalyIds([]);
    AuthService.updateUserPreferences({ dismissedAnomalyIds: [] });
    if (typeof window !== 'undefined') {
      try { localStorage.removeItem('fintrack_dismissed_anomalies'); } catch {}
    }
  };

  // 4. Ocultar o mostrar la píldora informativa en Overview: sincronizada a profiles.preferences
  const handleToggleHideOverviewAudit = (hide: boolean) => {
    setIsOverviewAuditDismissed(hide);
    AuthService.updateUserPreferences({ hideOverviewAudit: hide });
    if (typeof window !== 'undefined') {
      try { localStorage.setItem('fintrack_hide_overview_audit', String(hide)); } catch {}
    }
  };

  // Evolución Histórica Multimes (para gráfico de barras y analítica dinámica).
  // Se deriva por completo de datos reales: la salida de caja de cada mes es la
  // suma de las transacciones cuyo vencimiento cae en ese mes (neta de reembolsos),
  // es decir diagnostic.realCashOutflow generalizado a todo el historial cargado.
  // El ingreso combina el sueldo recurrente con los ingresos extra reales del mes.
  const monthlyHistoricalFlow = useMemo(() => {
    const currentSalary = salaries.reduce((acc, s) => acc + s.amount, 0);

    // "Hoy" real: los meses posteriores al mes en curso se marcan como proyectados.
    const nowRef = new Date();
    const realCurrentKey = `${nowRef.getFullYear()}-${(nowRef.getMonth() + 1).toString().padStart(2, '0')}`;
    const yearPrefix = `${currentYear}-`;

    // Dos agregados netos por mes del año visible (ambos descuentan reembolsos):
    //  - outByMonth: salida real de caja (débito/efectivo + pagos ejecutados a tarjetas/deudas + compromisos futuros netos).
    //  - consumedByMonth: gasto devengado (por fecha en que se realizó el gasto).
    const outByMonth = new Map<string, number>();
    const consumedByMonth = new Map<string, number>();
    const candidateMonths = new Set<string>();

    const creditCardIds = paymentMethods.filter(p => p.type === 'credit').map(p => p.id);

    transactions.forEach(t => {
      const net = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
      const isCard = creditCardIds.includes(t.paymentMethodId);

      // Consumo devengado: fecha en que se realizó la compra
      const dateKey = (t.date || '').slice(0, 7);
      if (dateKey.startsWith(yearPrefix)) {
        consumedByMonth.set(dateKey, (consumedByMonth.get(dateKey) || 0) + net);
        candidateMonths.add(dateKey);
      }

      // Si es gasto en débito/efectivo, la salida física de caja coincide con la fecha del gasto
      if (!isCard) {
        if (dateKey.startsWith(yearPrefix)) {
          outByMonth.set(dateKey, (outByMonth.get(dateKey) || 0) + net);
          candidateMonths.add(dateKey);
        }
      }
    });

    // Salidas reales y proyectadas de tarjetas de crédito:
    // Para meses pasados y en curso (<= realCurrentKey): salidas de caja bancaria reales ejecutadas (abonos desde débito)
    cardPayments.forEach(p => {
      if (p.sourceType === 'MERCHANT_REFUND' || p.sourceType === 'BANK_CREDIT' || p.sourceType === 'USD_SAVINGS_ACCOUNT') return;
      const k = (p.paymentDate || '').slice(0, 7);
      if (k.startsWith(yearPrefix) && k <= realCurrentKey) {
        const nom = p.originalAmount !== undefined ? p.originalAmount : p.amountPaid;
        const pen = p.amountPen !== undefined 
          ? p.amountPen 
          : (p.currency === 'USD' && p.exchangeRate ? Math.round(nom * p.exchangeRate * 100) / 100 : p.amountPaid);
        const itf = p.itfAmount || 0;
        outByMonth.set(k, (outByMonth.get(k) || 0) + pen + itf);
        candidateMonths.add(k);
      }
    });

    // Para meses futuros (> realCurrentKey): salidas proyectadas según saldo insoluto real de cuotas no cubiertas (PEN + USD)
    (cardAmortization.unpaidTotalPenByMonth || cardAmortization.unpaidPenByMonth).forEach((unpaidTotal, k) => {
      if (k.startsWith(yearPrefix) && k > realCurrentKey && unpaidTotal > 0.005) {
        outByMonth.set(k, (outByMonth.get(k) || 0) + unpaidTotal);
        candidateMonths.add(k);
      }
    });

    // Salidas por deudas propias a acreedores (pagos efectuados + deudas programadas no pagadas en meses actuales/futuros)
    payables.forEach(p => {
      const isUsd = p.currency === 'USD';
      const exRate = p.exchangeRate || FALLBACK_USD_PEN_RATE;
      (p.payments || []).forEach(pay => {
        const payKey = (pay.paymentDate || '').slice(0, 7);
        if (payKey.startsWith(yearPrefix)) {
          const pen = isUsd ? (pay.amountPaid || pay.amount || 0) * exRate : (pay.amountPaid || pay.amount || 0);
          outByMonth.set(payKey, (outByMonth.get(payKey) || 0) + pen);
          consumedByMonth.set(payKey, (consumedByMonth.get(payKey) || 0) + pen);
          candidateMonths.add(payKey);
        }
      });
      if (p.status !== 'PAID') {
        const dueKey = (p.dueDate || '').slice(0, 7);
        if (dueKey.startsWith(yearPrefix) && dueKey >= realCurrentKey) {
          const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
          const pen = isUsd ? rem * exRate : rem;
          outByMonth.set(dueKey, (outByMonth.get(dueKey) || 0) + pen);
          candidateMonths.add(dueKey);
        }
      }
    });

    // Meses candidatos del año: los que tienen actividad real (gastos vencidos,
    // gastos registrados o ingresos extra), más el mes en curso y el visible.
    Object.keys(extraIncomes).forEach(k => { if (k.startsWith(yearPrefix)) candidateMonths.add(k); });
    if (monthKey.startsWith(yearPrefix)) candidateMonths.add(monthKey);
    if (realCurrentKey.startsWith(yearPrefix)) candidateMonths.add(realCurrentKey);

    // Sin datos del año todavía: no inventamos meses.
    if (candidateMonths.size === 0) return [];

    // Rango contiguo desde el primer al último mes con actividad (sin huecos).
    const monthNums = Array.from(candidateMonths).map(k => parseInt(k.split('-')[1], 10));
    const firstMonth = Math.min(...monthNums);
    const lastMonth = Math.max(...monthNums);

    const items = [];
    for (let m = firstMonth; m <= lastMonth; m++) {
      const key = `${currentYear}-${m.toString().padStart(2, '0')}`;
      const extraTotal = (extraIncomes[key] || []).reduce((acc, curr) => acc + curr.amount, 0);
      // Sueldo real del mes (si se guardó uno propio); si no, el sueldo global vigente.
      const monthSalary = (key in monthlySalaries) ? monthlySalaries[key] : currentSalary;
      const inVal = Number((monthSalary + extraTotal).toFixed(2));
      const outVal = Number((outByMonth.get(key) || 0).toFixed(2));
      const consumed = Number((consumedByMonth.get(key) || 0).toFixed(2));
      const savings = Number((inVal - outVal).toFixed(2));

      items.push({
        key,
        label: `${MONTH_NAMES[m].slice(0, 3)} ${currentYear}`,
        inVal,
        outVal,
        consumed,
        savings,
        isProjected: key > realCurrentKey
      });
    }
    return items;
  }, [salaries, monthlySalaries, extraIncomes, transactions, payables, cardPayments, cardAmortization, paymentMethods, monthKey, currentYear]);

  // Score de Salud Financiera DETERMINISTA (0-100). Se calcula en código para ser
  // reproducible; la IA solo lo explica/prioriza después. Reutiliza el diagnóstico
  // de liquidez, la deuda de tarjetas y la evolución histórica ya derivados.
  const financialHealth = useMemo(() => {
    const currentFlow = monthlyHistoricalFlow.find(m => m.key === monthKey);
    const totalIncome = currentFlow?.inVal || (diagnostic.totalAvailable - initialDebitForMonth - debitStats.collectedFromDebtors) || totalSalaryAmount;
    const cardObligations = cardDebtSummary.reduce((acc, c) => acc + (c.consumedToDate || 0) + (c.futureInstallmentsDebt || 0) + (c.initialDebt || 0), 0);
    const cardPaid = cardDebtSummary.reduce((acc, c) => acc + (c.paidToDate || 0), 0);
    return computeFinancialHealthScore({
      totalIncome,
      liquidityMargin: diagnostic.liquidityMargin,
      savingsRatePercentage: diagnostic.savingsRatePercentage,
      cardObligations,
      cardPaid,
      historicalFlow: monthlyHistoricalFlow,
      currentMonthKey: monthKey
    });
  }, [monthlyHistoricalFlow, monthKey, diagnostic, cardDebtSummary, initialDebitForMonth, debitStats.collectedFromDebtors, totalSalaryAmount]);

  // Filtro de transacciones (Búsqueda + Categoría + Tarjeta/Medio + Tipo Fijo/Variable)
  const filteredTransactions = useMemo(() => {
    return currentMonthTransactions.filter(t => {
      const matchSearch = t.description.toLowerCase().includes(searchQuery.toLowerCase());
      const matchCat = selectedCategory === 'ALL' || t.categoryId === selectedCategory;
      const matchType =
        txTypeFilter === 'ALL' ||
        (txTypeFilter === 'FIXED' ? !!t.isFixedSubscription : !t.isFixedSubscription);
      let matchMethod = selectedPaymentMethod === 'ALL';
      if (!matchMethod) {
        const resolved = resolvePaymentMethod(t, paymentMethods);
        matchMethod = resolved?.id === selectedPaymentMethod || t.paymentMethodId === selectedPaymentMethod;
      }
      return matchSearch && matchCat && matchType && matchMethod;
    });
  }, [currentMonthTransactions, searchQuery, selectedCategory, txTypeFilter, selectedPaymentMethod, paymentMethods]);

  // Movimientos unificados para la tabla y feed táctil (Gastos, Pagos Tarjeta, Ingresos, Pagos de Deudas y Cobros de Préstamos)
  type UnifiedMovement =
    | { kind: 'transaction'; data: Transaction; sortDate: string }
    | { kind: 'card_payment'; data: CardPayment; index: number; sortDate: string }
    | { kind: 'income'; data: { id: string; description: string; amount: number; date: string; type: 'salary' | 'extra' | 'borrowed'; createdAt?: string }; sortDate: string }
    | { kind: 'payable_payment'; data: { id: string; payableId: string; creditorName: string; description: string; amount: number; currency?: 'PEN' | 'USD'; exchangeRate?: number; paymentDate: string; notes?: string; createdAt?: string }; sortDate: string }
    | { kind: 'receivable_payment'; data: { id: string; receivableId: string; debtorName: string; description: string; amount: number; currency?: 'PEN' | 'USD'; exchangeRate?: number; paymentDate: string; paymentMethodId?: string; notes?: string; createdAt?: string }; sortDate: string }
    | { kind: 'scheduled_payable'; data: { id: string; payableId: string; creditorName: string; description: string; amountPen: number; currency?: 'PEN' | 'USD'; remaining: number; dueDate: string }; sortDate: string };

  const combinedMovements = useMemo<UnifiedMovement[]>(() => {
    const items: UnifiedMovement[] = [];

    // 1. Gastos (si no se filtró exclusivamente por pagos de tarjeta, ingresos o deudas)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'FIXED' || txTypeFilter === 'VARIABLE') {
      filteredTransactions.forEach(t => {
        items.push({ kind: 'transaction', data: t, sortDate: t.date });
      });
    }

    // 2. Pagos a tarjeta (incluidos cuando es ALL o CARD_PAYMENTS)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'CARD_PAYMENTS') {
      currentMonthCardPayments.forEach((pay, idx) => {
        const pm = resolvePaymentMethod({ paymentMethodId: pay.paymentMethodId }, paymentMethods) || paymentMethods.find(p => p.id === pay.paymentMethodId);
        const searchMatches = !searchQuery ||
          `pago tarjeta ${pm?.name || ''} amortización débito abono`.toLowerCase().includes(searchQuery.toLowerCase());
        const catMatches = selectedCategory === 'ALL';
        const methodMatches = selectedPaymentMethod === 'ALL' || pay.paymentMethodId === selectedPaymentMethod || pm?.id === selectedPaymentMethod;
        if (searchMatches && catMatches && methodMatches) {
          items.push({ kind: 'card_payment', data: pay, index: idx, sortDate: pay.paymentDate });
        }
      });
    }

    // 3. Ingresos del mes (Sueldos e Ingresos Extras)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'INCOMES') {
      const [y, m] = monthKey.split('-').map(Number);
      salaries.forEach(sal => {
        const effectivePayDay = getEffectiveDayOfMonth(y, m, sal.payDay);
        const salDate = `${monthKey}-${effectivePayDay.toString().padStart(2, '0')}`;
        const searchMatches = !searchQuery || `sueldo ${sal.source}`.toLowerCase().includes(searchQuery.toLowerCase());
        if (searchMatches && selectedCategory === 'ALL' && selectedPaymentMethod === 'ALL') {
          items.push({
            kind: 'income',
            data: {
              id: `sal-${sal.id}-${monthKey}`,
              description: `Sueldo: ${sal.source}`,
              amount: sal.amount,
              date: salDate,
              type: 'salary'
            },
            sortDate: salDate
          });
        }
      });

      currentOtherIncomes.forEach(oi => {
        if (oi.id && oi.id.startsWith('inc-loan-')) return;
        const searchMatches = !searchQuery || `ingreso extra ${oi.description}`.toLowerCase().includes(searchQuery.toLowerCase());
        if (searchMatches && selectedCategory === 'ALL' && selectedPaymentMethod === 'ALL') {
          items.push({
            kind: 'income',
            data: {
              id: oi.id,
              description: `Ingreso Extra: ${oi.description}`,
              amount: oi.amount,
              date: oi.receivedDate,
              type: 'extra'
            },
            sortDate: oi.receivedDate
          });
        }
      });
    }

    // 3.b Préstamos recibidos acreditados a cuenta débito (Ingreso de dinero en cuenta)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'INCOMES' || txTypeFilter === 'PAYABLES') {
      payables.forEach(p => {
        if (p.isCreditedToDebit && (p.issueDate || '').startsWith(monthKey)) {
          const searchMatches = !searchQuery || `prestamo recibido deuda ${p.creditorName} ${p.description}`.toLowerCase().includes(searchQuery.toLowerCase());
          if (searchMatches && selectedCategory === 'ALL' && selectedPaymentMethod === 'ALL') {
            const isUsd = p.currency === 'USD';
            const exRate = p.exchangeRate || 1;
            const orig = (isUsd && p.originalAmount) ? p.originalAmount : (p.originalAmount ?? p.totalAmount ?? 0);
            const penAmount = isUsd ? (p.amountPen || orig * exRate) : orig;
            items.push({
              kind: 'income',
              data: {
                id: `borrowed-${p.id}`,
                description: `Préstamo recibido: ${p.creditorName}${p.description ? ` - ${p.description}` : ''}`,
                amount: penAmount,
                date: p.issueDate,
                type: 'borrowed'
              },
              sortDate: p.issueDate
            });
          }
        }
      });
    }

    // 4. Pagos a Mis Deudas (Amortizaciones realizadas en el mes)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'PAYABLES') {
      payables.forEach(p => {
        (p.payments || []).forEach(pay => {
          if (pay.paymentDate.startsWith(monthKey)) {
            const searchMatches = !searchQuery || `deuda ${p.creditorName} ${p.description} pago`.toLowerCase().includes(searchQuery.toLowerCase());
            const catMatches = selectedCategory === 'ALL';
            const methodMatches = selectedPaymentMethod === 'ALL' || pay.paymentMethodId === selectedPaymentMethod;
            if (searchMatches && catMatches && methodMatches) {
              items.push({
                kind: 'payable_payment',
                data: {
                  id: pay.id,
                  payableId: p.id,
                  creditorName: p.creditorName,
                  description: p.description,
                  amount: pay.amount,
                  currency: p.currency,
                  exchangeRate: p.exchangeRate,
                  paymentDate: pay.paymentDate,
                  notes: pay.notes,
                  createdAt: pay.createdAt
                },
                sortDate: pay.paymentDate
              });
            }
          }
        });
      });

      // Vencimientos programados de mis deudas (dueDate en el mes visible, con saldo
      // pendiente): se listan como "programado" para tenerlos en el radar, sin ser
      // aún un movimiento real. sortDate = fecha de vencimiento.
      payables.forEach(p => {
        if (!p.dueDate || !p.dueDate.startsWith(monthKey) || p.status === 'PAID') return;
        const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
        if (rem <= 0) return;
        const remPen = p.currency === 'USD' ? rem * (p.exchangeRate || 1) : rem;
        const searchMatches = !searchQuery || `deuda ${p.creditorName} ${p.description} programado vencimiento`.toLowerCase().includes(searchQuery.toLowerCase());
        if (searchMatches && selectedCategory === 'ALL' && selectedPaymentMethod === 'ALL') {
          items.push({
            kind: 'scheduled_payable',
            data: {
              id: `sched-${p.id}`,
              payableId: p.id,
              creditorName: p.creditorName,
              description: p.description,
              amountPen: remPen,
              currency: p.currency,
              remaining: rem,
              dueDate: p.dueDate
            },
            sortDate: p.dueDate
          });
        }
      });
    }

    // 5. Cobros de Préstamos Otorgados (Ingresos recibidos por cobranzas a deudores)
    if (txTypeFilter === 'ALL' || txTypeFilter === 'INCOMES') {
      const defaultDebitPmId = paymentMethods.find(pm => pm.type === 'debit' || pm.type === 'cash')?.id || 'pm-1';
      receivables.forEach(r => {
        // Misma fuente que el saldo de débito: cada abono en su fecha real de cobro.
        const effectivePayments = getReceivableCollectionEntries(r).map(e => (
          e.isLegacy ? { ...e.payment, paymentMethodId: defaultDebitPmId, notes: 'Cobro de préstamo' } : e.payment
        ));

        effectivePayments.forEach(pay => {
          const pDate = (pay.paymentDate || '').split('T')[0];
          if (pDate.startsWith(monthKey)) {
            const searchMatches = !searchQuery ||
              `cobro prestamo ${r.debtorName} ${r.description} ${pay.notes || ''}`.toLowerCase().includes(searchQuery.toLowerCase());

            const selectedCatObj = categories.find(c => c.id === selectedCategory);
            const catName = selectedCatObj ? selectedCatObj.name.toLowerCase() : '';
            const catMatches = selectedCategory === 'ALL' ||
              catName.includes('préstamo') ||
              catName.includes('prestamo') ||
              catName.includes('ingreso') ||
              catName.includes('otro');

            const selectedPmObj = paymentMethods.find(pm => pm.id === selectedPaymentMethod);
            const isDebitOrCashSelected = selectedPmObj ? (selectedPmObj.type === 'debit' || selectedPmObj.type === 'cash') : false;
            const isPayUnassignedOrDebit = !pay.paymentMethodId || pay.paymentMethodId === 'pm-1' ||
              paymentMethods.some(pm => pm.id === pay.paymentMethodId && (pm.type === 'debit' || pm.type === 'cash'));
            const methodMatches = selectedPaymentMethod === 'ALL' ||
              pay.paymentMethodId === selectedPaymentMethod ||
              (isDebitOrCashSelected && isPayUnassignedOrDebit);

            if (searchMatches && catMatches && methodMatches) {
              items.push({
                kind: 'receivable_payment',
                data: {
                  id: pay.id,
                  receivableId: r.id,
                  debtorName: r.debtorName,
                  description: r.description,
                  amount: pay.amount,
                  currency: r.currency,
                  exchangeRate: r.exchangeRate,
                  paymentDate: pDate,
                  paymentMethodId: pay.paymentMethodId,
                  notes: pay.notes,
                  createdAt: pay.createdAt
                },
                sortDate: pDate
              });
            }
          }
        });
      });
    }

    // Orden determinista: por fecha descendente y, ante empate (mismo día), por un
    // texto/id estable.
    const tieKey = (m: UnifiedMovement): string => {
      switch (m.kind) {
        case 'transaction': return `${m.data.description} ${m.data.id}`;
        case 'income': return `${m.data.description} ${m.data.id}`;
        case 'payable_payment': return `${m.data.creditorName} ${m.data.description} ${m.data.id}`;
        case 'receivable_payment': return `${m.data.debtorName} ${m.data.description} ${m.data.id}`;
        case 'card_payment': return `${m.data.paymentMethodId} ${m.data.id || m.index}`;
        case 'scheduled_payable': return `${m.data.creditorName} ${m.data.id}`;
      }
    };
    const getMovementCreatedAt = (m: UnifiedMovement): string => {
      switch (m.kind) {
        case 'transaction':
          return m.data.createdAt || (m.data.notes || '').match(/\[created:([^\]]+)\]/)?.[1] || '';
        case 'receivable_payment':
          return m.data.createdAt || (m.data.notes || '').match(/\[created:([^\]]+)\]/)?.[1] || '';
        case 'payable_payment':
          return m.data.createdAt || (m.data.notes || '').match(/\[created:([^\]]+)\]/)?.[1] || '';
        case 'card_payment':
          return (m.data.notes || '').match(/\[created:([^\]]+)\]/)?.[1] || '';
        case 'income':
          return m.data.createdAt || '';
        case 'scheduled_payable':
          return '';
      }
    };

    return items.sort((a, b) => {
      const dateDiff = new Date(b.sortDate).getTime() - new Date(a.sortDate).getTime();
      if (dateDiff !== 0) return dateDiff;
      const caA = getMovementCreatedAt(a);
      const caB = getMovementCreatedAt(b);
      const createdDiff = caB.localeCompare(caA);
      if (createdDiff !== 0) return createdDiff;
      return tieKey(a).localeCompare(tieKey(b));
    });
  }, [txTypeFilter, filteredTransactions, currentMonthCardPayments, paymentMethods, searchQuery, selectedCategory, selectedPaymentMethod, salaries, monthKey, currentOtherIncomes, payables, receivables, currentDateStr]);

  // Total de movimientos del mes SIN filtros — fuente única para el badge de "Movimientos"
  const monthMovementsTotal = useMemo(() => {
    const payablePaymentsThisMonth = payables.reduce(
      (acc, p) => acc + (p.payments || []).filter(pay => pay.paymentDate.startsWith(monthKey)).length,
      0
    );
    const borrowedCreditsThisMonth = payables.filter(
      p => p.isCreditedToDebit && (p.issueDate || '').startsWith(monthKey)
    ).length;
    const receivablePaymentsThisMonth = receivables.reduce((acc, r) => {
      return acc + getReceivableCollectionEntries(r).filter(e => e.date.startsWith(monthKey)).length;
    }, 0);
    const validOtherIncomesCount = currentOtherIncomes.filter(oi => !oi.id?.startsWith('inc-loan-')).length;

    return (
      currentMonthTransactions.length +
      currentMonthCardPayments.length +
      salaries.length +
      validOtherIncomesCount +
      borrowedCreditsThisMonth +
      payablePaymentsThisMonth +
      receivablePaymentsThisMonth
    );
  }, [currentMonthTransactions, currentMonthCardPayments, salaries, currentOtherIncomes, payables, receivables, monthKey, currentDateStr]);

  // Métricas Consolidadas de Préstamos y Deudas con Paridad Cambiaria
  const netLoansBalance = useMemo(() => {
    return totalReceivablesRemaining - totalPayablesRemaining;
  }, [totalReceivablesRemaining, totalPayablesRemaining]);

  // Separador Temporal "HOY" en Movimientos
  const isCurrentMonthViewed = currentYear === new Date().getFullYear() && currentMonth === (new Date().getMonth() + 1);
  const todayDividerIndex = useMemo(() => {
    if (!isCurrentMonthViewed) return -1;
    return combinedMovements.findIndex(item => item.sortDate <= currentDateStr);
  }, [isCurrentMonthViewed, combinedMovements, currentDateStr]);

  const monthNames = MONTH_NAMES;

  const handleOpenEditCard = (card: PaymentMethod) => {
    setEditingCardId(card.id);
    setEditCardName(card.name);
    setEditCardLimit(card.creditLimit ? card.creditLimit.toString() : '');
    setEditCardCloseDay(card.billingCloseDay ? card.billingCloseDay.toString() : '20');
    setEditCardDueDay(card.paymentDueDay ? card.paymentDueDay.toString() : '15');
    setEditCardColor(card.color || '#2563eb');
    setEditCardInitialDebt(card.initialDebt !== undefined && card.initialDebt !== null ? card.initialDebt.toString() : '');
    setIsEditCardModalOpen(true);
  };

  const handleSaveEditCard = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCardId || !editCardName) return;

    const targetPm = paymentMethods.find(p => p.id === editingCardId);
    if (targetPm) {
      const updatedPm: PaymentMethod = {
        ...targetPm,
        name: editCardName,
        creditLimit: editCardLimit ? parseFloat(editCardLimit) : targetPm.creditLimit,
        billingCloseDay: editCardCloseDay ? parseInt(editCardCloseDay, 10) : targetPm.billingCloseDay,
        paymentDueDay: editCardDueDay ? parseInt(editCardDueDay, 10) : targetPm.paymentDueDay,
        color: editCardColor,
        initialDebt: editCardInitialDebt ? parseFloat(editCardInitialDebt) : 0
      };
      setPaymentMethods(prev =>
        prev.map(pm => (pm.id === editingCardId ? updatedPm : pm))
      );
      // PUT a Supabase en la nube
      SupabaseDataService.updatePaymentMethod(updatedPm);
    }

    setIsEditCardModalOpen(false);
    setEditingCardId(null);
  };

  const promptDeleteTransaction = (t: Transaction) => {
    const cat = categories.find(c => c.id === t.categoryId);
    const pm = resolvePaymentMethod(t, paymentMethods);
    let futureCount = 0;
    if (t.isFixedSubscription) {
      const normDesc = t.description.trim().toLowerCase();
      futureCount = transactions.filter(tx =>
        tx.id !== t.id &&
        tx.isFixedSubscription &&
        tx.description.trim().toLowerCase() === normDesc &&
        (tx.categoryId === t.categoryId || tx.paymentMethodId === t.paymentMethodId) &&
        tx.date > t.date
      ).length;
    }
    setItemToDelete({
      id: t.id,
      type: 'transaction',
      description: t.description,
      amount: t.amountPen,
      currency: t.currency,
      date: t.date,
      categoryName: cat?.name,
      paymentMethodName: pm?.name,
      paymentMethodColor: pm?.color,
      isFixed: t.isFixedSubscription,
      futureOccurrencesCount: futureCount
    });
  };

  // Salida de dinero (desembolso) registrada junto con un préstamo, si existe.
  const findLoanDisbursement = useCallback((receivableId: string) => {
    const target = receivableId.toLowerCase();
    return transactions.find(t => getLoanDisbursementReceivableId(t) === target);
  }, [transactions]);

  // Persiste los ids de préstamos cuya salida se conserva sin el préstamo.
  const dismissOrphanLoanIds = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setDismissedOrphanLoanIds(prev => {
      const next = Array.from(new Set([...prev, ...ids.map(id => id.toLowerCase())]));
      if (next.length === prev.length) return prev;
      AuthService.updateUserPreferences({ dismissedOrphanLoanIds: next });
      if (typeof window !== 'undefined') {
        try { localStorage.setItem('fintrack_dismissed_orphan_loans', JSON.stringify(next)); } catch {}
      }
      return next;
    });
  }, []);

  // Abre el confirmador de borrado de un préstamo con el contexto necesario para
  // ofrecer revertir sus cobros y decidir qué hacer con la salida vinculada.
  const promptDeleteReceivable = (rec: Receivable, debtorLabel?: string) => {
    const entries = getReceivableCollectionEntries(rec);
    const linked = findLoanDisbursement(rec.id);
    setItemToDelete({
      id: rec.id,
      type: 'receivable',
      description: `${debtorLabel || rec.debtorName}: ${rec.description}`,
      amount: rec.remainingAmount > 0 ? rec.remainingAmount : rec.originalAmount,
      currency: rec.currency,
      date: rec.loanDate || rec.createdAt || rec.dueDate,
      categoryName: 'Cuenta por Cobrar',
      collectedAmount: rec.paidAmount || 0,
      collectionsCount: entries.length,
      linkedTransaction: linked ? { id: linked.id, date: linked.date, amountPen: linked.amountPen } : undefined
    });
  };

  // Confirmador de borrado de una deuda propia ("Yo Debo"): muestra lo pagado y lo
  // acreditado a débito, que dejan de contar en el saldo al eliminarla.
  const promptDeletePayable = (p: Payable, creditorLabel?: string) => {
    const isUsd = p.currency === 'USD';
    const rate = p.exchangeRate || FALLBACK_USD_PEN_RATE;
    const orig = (isUsd && p.originalAmount) ? p.originalAmount : (p.originalAmount ?? p.totalAmount ?? 0);
    const paid = p.paidAmount ?? 0;
    const rem = (isUsd && p.remainingAmount > orig) ? Math.max(0, orig - paid) : (p.remainingAmount ?? orig);
    setItemToDelete({
      id: p.id,
      type: 'payable',
      description: `${creditorLabel || p.creditorName}: ${p.description}`,
      amount: rem > 0 ? rem : orig,
      currency: p.currency,
      date: p.issueDate,
      categoryName: 'Deuda por pagar',
      payablePaidPen: isUsd ? paid * rate : paid,
      payableCreditedPen: p.isCreditedToDebit ? (isUsd ? (p.amountPen || orig * rate) : orig) : 0
    });
  };

  const handleConfirmDelete = (options?: { deleteLinkedTransaction?: boolean }) => {
    if (!itemToDelete) return;
    if (itemToDelete.type === 'transaction') {
      deleteTransactionById(itemToDelete.id);
    } else if (itemToDelete.type === 'income') {
      deleteExtraIncome(itemToDelete.id);
    } else if (itemToDelete.type === 'payable') {
      handleDeletePayable(itemToDelete.id);
    } else if (itemToDelete.type === 'receivable') {
      deleteReceivable(itemToDelete.id);
      const linked = itemToDelete.linkedTransaction;
      if (linked) {
        if (options?.deleteLinkedTransaction) {
          deleteTransactionById(linked.id);
        } else {
          // La salida se conserva a propósito: no ofrecer restaurar este préstamo.
          dismissOrphanLoanIds([itemToDelete.id]);
        }
      }
    }
    setItemToDelete(null);
  };

  // Alternativa segura al borrado: el préstamo vuelve a Pendientes sin cobros.
  const handleRevertReceivableFromDelete = () => {
    if (!itemToDelete || itemToDelete.type !== 'receivable') return;
    revertReceivableCollections(itemToDelete.id);
    setItemToDelete(null);
  };

  // Préstamos borrados cuya salida sigue en Movimientos (y no se descartaron):
  // se pueden reconstruir con el mismo id, deudor, monto y fecha.
  const orphanLoanDisbursements = useMemo(() => {
    if (!areReceivablesSynced) return [] as Receivable[];
    const existing = new Set(receivables.map(r => r.id.toLowerCase()));
    const dismissed = new Set(dismissedOrphanLoanIds);
    const seen = new Set<string>();
    const result: Receivable[] = [];
    transactions.forEach(t => {
      const recId = getLoanDisbursementReceivableId(t);
      if (!recId || existing.has(recId) || dismissed.has(recId) || seen.has(recId)) return;
      const rebuilt = buildReceivableFromDisbursement(t);
      if (!rebuilt) return;
      seen.add(recId);
      result.push(rebuilt);
    });
    return result.sort((a, b) => (a.loanDate || '').localeCompare(b.loanDate || ''));
  }, [areReceivablesSynced, receivables, transactions, dismissedOrphanLoanIds]);

  // Restaura los préstamos huérfanos como pendientes de cobro (sin crear nuevas
  // salidas: la original sigue en Movimientos y queda vinculada otra vez).
  const restoreOrphanLoans = () => {
    if (orphanLoanDisbursements.length === 0) return;
    const toRestore = orphanLoanDisbursements.filter(o => !receivables.some(r => r.id.toLowerCase() === o.id));
    if (toRestore.length === 0) return;
    setReceivables(prev => [...toRestore, ...prev]);
    toRestore.forEach(rec => SupabaseDataService.createReceivable(rec));
  };

  const dismissOrphanLoans = () => {
    dismissOrphanLoanIds(orphanLoanDisbursements.map(o => o.id));
  };

  const handleConfirmDeleteFuture = () => {
    if (!itemToDelete) return;
    if (itemToDelete.type === 'transaction') {
      deleteTransactionAndFuture(itemToDelete.id);
    } else if (itemToDelete.type === 'income') {
      deleteExtraIncome(itemToDelete.id);
    } else if (itemToDelete.type === 'payable') {
      handleDeletePayable(itemToDelete.id);
    } else if (itemToDelete.type === 'receivable') {
      deleteReceivable(itemToDelete.id);
    }
    setItemToDelete(null);
  };

  const handleDeleteTransaction = (id: string) => {
    const t = transactions.find(tx => tx.id === id);
    if (t) {
      promptDeleteTransaction(t);
    } else {
      deleteTransactionById(id);
    }
  };

  // Fija un override manual del saldo inicial del mes (ancla la cadena en este mes).
  // El input vive local en AdjustDebitModal.
  const adjustDebit = (value: string) => {
    const newBal = Math.round((parseFloat(value || '0') || 0) * 100) / 100;
    setInitialDebitBalances(prev => ({
      ...prev,
      [monthKey]: newBal
    }));
    // Sincronizar saldo de débito en Supabase
    SupabaseDataService.updateInitialDebitBalance(currentYear, currentMonth, newBal);
    setIsAdjustDebitModalOpen(false);
  };

  // Restaura el arrastre automático: elimina el override manual del mes para que el
  // saldo inicial vuelva a derivarse del cierre del mes anterior. Persistimos 0 en la
  // nube (el cargador trata > 0 como override, así que 0 equivale a "sin override").
  const clearDebitOverride = () => {
    setInitialDebitBalances(prev => {
      if (!(monthKey in prev)) return prev;
      const next = { ...prev };
      delete next[monthKey];
      return next;
    });
    SupabaseDataService.updateInitialDebitBalance(currentYear, currentMonth, 0, false);
    setIsAdjustDebitModalOpen(false);
  };

  // Crea una tarjeta/medio de pago. El estado del formulario vive local en CardModal.
  const createCard = (data: {
    name: string;
    type: 'credit' | 'debit';
    closeDay: string;
    dueDay: string;
    limit: string;
    color: string;
    initialDebt: string;
  }) => {
    if (!data.name) return;

    const newCard: PaymentMethod = {
      id: generateUUID(),
      name: data.name,
      type: data.type,
      billingCloseDay: data.type === 'credit' ? parseInt(data.closeDay, 10) : undefined,
      paymentDueDay: data.type === 'credit' ? parseInt(data.dueDay, 10) : undefined,
      color: data.color,
      icon: data.type === 'credit' ? 'CreditCard' : 'Banknote',
      isActive: true,
      creditLimit: parseFloat(data.limit || '0'),
      initialDebt: data.initialDebt ? parseFloat(data.initialDebt) : 0
    };

    setPaymentMethods(prev => [...prev, newCard]);
    // POST a Supabase en la nube
    SupabaseDataService.createPaymentMethod(newCard);
    setIsCardModalOpen(false);
  };

  const renderTodayDividerRow = (keySuffix: string | number) => (
    <tr key={`today-divider-${keySuffix}`} className="today-divider-row">
      <td colSpan={6}>
        <div className="today-divider-container">
          <div className="today-divider-line" />
          <div className="today-divider-badge">
            <span className="today-pulse-dot" />
            <span>HOY ({formatDisplayDate(currentDateStr)}) — Movimientos Registrados Hasta la Fecha</span>
          </div>
          <div className="today-divider-line" />
        </div>
      </td>
    </tr>
  );

  const renderTodayDividerMobile = (keySuffix: string | number) => (
    <div key={`today-mobile-divider-${keySuffix}`} className="today-divider-container" style={{ margin: '14px 0 10px' }}>
      <div className="today-divider-line" />
      <div className="today-divider-badge">
        <span className="today-pulse-dot" />
        <span>HOY ({formatDisplayDate(currentDateStr)})</span>
      </div>
      <div className="today-divider-line" />
    </div>
  );

  return {
    // Usuario / sesión
    currentUser,
    handleLogout,

    // Recarga de datos (pull-to-refresh) y estados de carga
    reloadData,
    isInitialLoading,
    isRefreshingData,

    // Tema
    theme,
    toggleTheme,

    // Navegación de pestañas
    activeTab,
    setActiveTab,
    loansSubTab,
    setLoansSubTab,

    // Navegación de mes
    currentYear,
    currentMonth,
    isMonthDropdownOpen,
    setIsMonthDropdownOpen,
    monthPickerRef,
    handlePrevMonth,
    handleNextMonth,
    handleGoToCurrentMonth,
    handleSelectMonth,
    monthNames,

    // Contexto temporal derivado
    now,
    monthKey,
    isCurrentActiveMonth,
    isPastMonth,
    isFutureMonth,
    isCurrentMonthViewed,
    currentDateStr,

    // Saldo débito inicial
    initialDebitBalances,
    setInitialDebitBalances,
    initialDebitForMonth,
    isInitialDebitAuto,
    adjustDebit,
    clearDebitOverride,

    // Medios de pago y categorías
    paymentMethods,
    setPaymentMethods,
    categories,
    setCategories,

    // Filtros de movimientos
    searchQuery,
    setSearchQuery,
    selectedCategory,
    setSelectedCategory,
    selectedPaymentMethod,
    setSelectedPaymentMethod,
    txTypeFilter,
    setTxTypeFilter,

    // Anomalías IA
    dismissedAnomalyIds,
    setDismissedAnomalyIds,
    handleDismissAnomaly,
    handleDismissAllAnomalies,
    handleResetDismissedAnomalies,
    isOverviewAuditDismissed,
    handleToggleHideOverviewAudit,

    // Modales varios
    isCardModalOpen,
    setIsCardModalOpen,
    isAdjustDebitModalOpen,
    setIsAdjustDebitModalOpen,
    itemToDelete,
    setItemToDelete,
    handleConfirmDelete,
    handleConfirmDeleteFuture,
    promptDeleteReceivable,
    promptDeletePayable,
    handleRevertReceivableFromDelete,
    orphanLoanDisbursements,
    restoreOrphanLoans,
    dismissOrphanLoans,
    debtConfirmData,
    setDebtConfirmData,

    // Backdrop de modales
    handleBackdropMouseDown,
    handleBackdropClick,

    // Editar tarjeta
    isEditCardModalOpen,
    setIsEditCardModalOpen,
    editingCardId,
    setEditingCardId,
    editCardName,
    setEditCardName,
    editCardType,
    setEditCardType,
    editCardLimit,
    setEditCardLimit,
    editCardCloseDay,
    setEditCardCloseDay,
    editCardDueDay,
    setEditCardDueDay,
    editCardColor,
    setEditCardColor,
    editCardInitialDebt,
    setEditCardInitialDebt,
    handleOpenEditCard,
    handleSaveEditCard,

    // Crear tarjeta
    createCard,

    // Analítica / proyecciones
    forecastHorizon,
    setForecastHorizon,
    isMoreMenuOpen,
    setIsMoreMenuOpen,
    cardsSubTab,
    setCardsSubTab,

    // Transacciones
    transactions,
    setTransactions,
    editingTransactionId,
    setEditingTransactionId,
    isExpenseModalOpen,
    setIsExpenseModalOpen,
    desc,
    setDesc,
    amount,
    setAmount,
    currency,
    setCurrency,
    exchangeRate,
    setExchangeRate,
    isFetchingTc,
    tcInfo,
    setHasUserManuallyEditedTc,
    isSubmittingExpense,
    isScanningReceipt,
    scanReceiptError,
    isParsingNaturalExpense,
    naturalExpenseError,
    modalNaturalText,
    setModalNaturalText,
    selectedCategoryId,
    setSelectedCategoryId,
    selectedMethodId,
    setSelectedMethodId,
    isRecurring,
    setIsRecurring,
    overrideDueDate,
    setOverrideDueDate,
    txDate,
    setTxDate,
    isRefundMode,
    setIsRefundMode,
    isInstallment,
    setIsInstallment,
    installmentsCount,
    setInstallmentsCount,
    hasInterest,
    setHasInterest,
    monthlyInstallmentAmount,
    setMonthlyInstallmentAmount,
    aiSuggestion,
    setAiSuggestion,
    currentMonthTransactions,
    modalDueDateDetail,
    modalCalculatedDueDate,
    fetchSunatRate,
    handleOpenCreateTransaction,
    handleOpenEditTransaction,
    handleScanReceiptFile,
    handleParseNaturalExpense,
    handleCreateTransaction,
    deleteTransactionById,
    deleteTransactionAndFuture,
    futureRecurringCopiesCount,
    recurringMethodChangeCopiesCount,
    recurringMethodScope,
    setRecurringMethodScope,
    handleDeleteTransaction,
    promptDeleteTransaction,

    // Ingresos
    salaries,
    setSalaries,
    monthlySalaryConfigs,
    setMonthlySalaryConfigs,
    extraIncomes,
    setExtraIncomes,
    currentOtherIncomes,
    totalSalaryAmount,
    isIncomeModalOpen,
    setIsIncomeModalOpen,
    editingIncome,
    setEditingIncome,
    handleOpenCreateIncome,
    handleOpenEditIncome,
    isSalaryModalOpen,
    setIsSalaryModalOpen,
    salarySource,
    setSalarySource,
    salaryAmount,
    setSalaryAmount,
    salaryPayDay,
    setSalaryPayDay,
    addExtraIncome,
    updateExtraIncome,
    creditLoanIncome,
    deleteExtraIncome,
    handleSaveSalary,
    handleOpenSalaryModal,

    // Abonos a tarjetas
    cardPayments,
    setCardPayments,
    currentMonthCardPayments,
    isPaymentModalOpen,
    setIsPaymentModalOpen,
    paymentSourceType,
    setPaymentSourceType,
    paymentCardId,
    setPaymentCardId,
    paymentAmount,
    setPaymentAmount,
    paymentCurrency,
    setPaymentCurrency,
    paymentExchangeRate,
    setPaymentExchangeRate,
    paymentTcInfo,
    hasUserManuallyEditedPaymentTc,
    setHasUserManuallyEditedPaymentTc,
    isFetchingPaymentTc,
    fetchPaymentSunatRate,
    paymentDate,
    setPaymentDate,
    paymentTargetMonth,
    setPaymentTargetMonth,
    prepaymentMode,
    setPrepaymentMode,
    editingCardPaymentId,
    editingCardPaymentIndex,
    showAllHistoricalPayments,
    setShowAllHistoricalPayments,
    handleOpenCreateCardPayment,
    handleOpenEditCardPayment,
    handleMakeCardPayment,
    handleClosePaymentModal,
    handleDeleteCardPayment,
    applyItf,
    setApplyItf,
    itfAmountInput,
    setItfAmountInput,

    // Cuentas por cobrar
    receivables,
    setReceivables,
    isReceivableModalOpen,
    setIsReceivableModalOpen,
    editingReceivableId,
    setEditingReceivableId,
    handleOpenEditReceivable,
    isCollectModalOpen,
    setIsCollectModalOpen,
    collectingRec,
    collectingDebtorGroup,
    collectAmountInput,
    setCollectAmountInput,
    collectPaymentDate,
    setCollectPaymentDate,
    collectPaymentNotes,
    setCollectPaymentNotes,
    expandedDebtors,
    setExpandedDebtors,
    receivablesFilter,
    setReceivablesFilter,
    debtorName,
    setDebtorName,
    loanDesc,
    setLoanDesc,
    loanAmount,
    setLoanAmount,
    loanCurrency,
    setLoanCurrency,
    loanExchangeRate,
    setLoanExchangeRate,
    loanDate,
    setLoanDate,
    loanIsDebitedFromAccount,
    setLoanIsDebitedFromAccount,
    loanPaymentMethodId,
    setLoanPaymentMethodId,
    isFetchingLoanTc,
    loanTcInfo,
    setHasUserManuallyEditedLoanTc,
    fetchLoanSunatRate,
    debtorGroups,
    filteredDebtorGroups,
    totalReceivablesRemaining,
    totalReceivablesRemainingUsd,
    handleOpenCollectModal,
    handleOpenGroupCollectModal,
    collectCurrency,
    collectRemaining,
    collectExchangeRate,
    collectHasMixedCurrency,
    handleCascadeCollect,
    handleCollectReceivable,
    handleSaveCollect,
    handleOpenAddLoanForDebtor,
    toggleDebtorExpanded,
    handleCreateReceivable,
    deleteReceivable,
    revertReceivableCollections,
    isEditCollectModalOpen,
    setIsEditCollectModalOpen,
    editingCollectRecId,
    editingCollectPaymentId,
    editCollectPaymentDate,
    setEditCollectPaymentDate,
    editCollectPaymentNotes,
    setEditCollectPaymentNotes,
    editCollectAmount,
    setEditCollectAmount,
    editCollectDebtorName,
    handleOpenEditCollectPayment,
    handleSaveEditCollectPayment,
    handleDeleteCollectPayment,

    // Mis deudas
    payables,
    setPayables,
    isPayableModalOpen,
    setIsPayableModalOpen,
    editingPayableId,
    setEditingPayableId,
    handleOpenEditPayable,
    isPayablePaymentModalOpen,
    setIsPayablePaymentModalOpen,
    payingPayable,
    payableCreditorName,
    setPayableCreditorName,
    payableDesc,
    setPayableDesc,
    payableAmount,
    setPayableAmount,
    payableDueDate,
    setPayableDueDate,
    payableIsCreditedToDebit,
    setPayableIsCreditedToDebit,
    payablePaymentAmount,
    setPayablePaymentAmount,
    payablePaymentDate,
    setPayablePaymentDate,
    payablePaymentNotes,
    setPayablePaymentNotes,
    payableCurrency,
    setPayableCurrency,
    payableExchangeRate,
    setPayableExchangeRate,
    payableIssueDate,
    setPayableIssueDate,
    isFetchingPayableTc,
    payableTcInfo,
    setHasUserManuallyEditedPayableTc,
    fetchPayableSunatRate,
    expandedCreditors,
    setExpandedCreditors,
    payablesFilter,
    setPayablesFilter,
    payingCreditorGroup,
    creditorGroups,
    filteredCreditorGroups,
    totalPayablesRemaining,
    totalPayablesRemainingUsd,
    handleOpenCreatePayable,
    handleCreatePayable,
    handleOpenAddLoanForCreditor,
    toggleCreditorExpanded,
    handleOpenGroupPayModal,
    handleCascadePay,
    handleOpenPayPayable,
    handlePayPayable,
    handleDeletePayable,
    navigateToPayableCreditor,
    navigateToDebtor,

    // Conciliación bancaria
    isParsingStatement,
    reconciliationSummary,
    setReconciliationSummary,
    reconciliationFilter,
    setReconciliationFilter,
    statementFileName,
    setStatementFileName,
    handleStatementFileUpload,
    handleImportStatementItem,
    handleImportAllUnmatched,

    // Cálculos derivados
    budget,
    debitStats,
    cardAmortization,
    prevMonthClosingBalance,
    monthlyComparison,
    diagnostic,
    financialHealth,
    cardAdvisor,
    cardDebtSummary,
    cardPaymentPlan,
    cardsLiquidityAssessment,
    categoryBreakdown,
    annualCategoryBreakdown,
    fixedExpensesTotal,
    forecastData,
    aiAnomalies,
    monthlyHistoricalFlow,
    filteredTransactions,
    combinedMovements,
    monthMovementsTotal,
    netLoansBalance,
    todayDividerIndex,

    // Helpers de formato / resolución (expuestos para consumidores)
    resolvePaymentMethod,
    formatDisplayDate,
    formatSoles,
    renderTodayDividerRow,
    renderTodayDividerMobile,
    getActiveInstallmentPlansForCard
  };
}

export type FinanceContextValue = ReturnType<typeof useFinanceController>;

const FinanceContext = createContext<FinanceContextValue | null>(null);

export function FinanceProvider({ children }: { children: React.ReactNode }) {
  const value = useFinanceController();
  return <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>;
}

export function useFinance(): FinanceContextValue {
  const ctx = useContext(FinanceContext);
  if (!ctx) {
    throw new Error('useFinance debe usarse dentro de un <FinanceProvider>');
  }
  return ctx;
}

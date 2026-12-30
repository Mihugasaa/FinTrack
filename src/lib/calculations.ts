import {
  PaymentMethod,
  Transaction,
  MonthlyBudget,
  Receivable,
  LiquidityDiagnostic,
  CardDebtSummary,
  OtherIncome,
  Payable,
  CardPayment,
  CardLiquidityStatus,
  CardLiquidityCoverage,
  CardPaymentPlanItem,
  CardsGlobalLiquidityAssessment,
  CardMonthCoverage,
  CardPendingCycle,
  CardAmortizationSchedule,
  ActiveInstallmentPlanInfo,
  ApplyPrepaymentParams,
  ApplyPrepaymentResult,
  PrepaymentMode,
  ReceivablePayment,
  LiquidatedInstallment,
  PrepaymentUndoInfo
} from '@/types';
import { FALLBACK_USD_PEN_RATE } from './constants';
import { generateUUID } from './utils';

/**
 * Días feriados oficiales del sistema financiero y laboral en Perú (MM-DD)
 */
export function isPeruvianBankHoliday(month: number, day: number): boolean {
  const md = `${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
  const holidays = [
    '01-01', // Año Nuevo
    '05-01', // Día del Trabajo
    '06-07', // Batalla de Arica y Día de la Bandera
    '06-29', // San Pedro y San Pablo
    '07-23', // Día de la Fuerza Aérea del Perú
    '07-28', // Fiestas Patrias
    '07-29', // Fiestas Patrias
    '08-06', // Batalla de Junín
    '08-30', // Santa Rosa de Lima
    '10-08', // Combate de Angamos
    '11-01', // Día de Todos los Santos
    '12-08', // Inmaculada Concepción
    '12-09', // Batalla de Ayacucho
    '12-25', // Navidad
  ];
  return holidays.includes(md);
}

/**
 * Traslada una fecha al siguiente día hábil bancario si cae sábado, domingo o feriado oficial
 */
export function adjustToNextBusinessDay(dateStr: string): {
  originalDate: string;
  adjustedDate: string;
  wasAdjusted: boolean;
  originalDayOfWeek?: string;
} {
  if (!dateStr || !dateStr.includes('-')) {
    return { originalDate: dateStr, adjustedDate: dateStr, wasAdjusted: false };
  }

  const [yStr, mStr, dStr] = dateStr.split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  const d = parseInt(dStr, 10);

  // Usar las 12:00 para evitar desajustes por horario de verano o zonas horarias
  const dateObj = new Date(y, m - 1, d, 12, 0, 0);
  const originalDay = dateObj.getDay();
  let wasAdjusted = false;

  while (true) {
    const dayOfWeek = dateObj.getDay(); // 0 = Domingo, 6 = Sábado
    const curMonth = dateObj.getMonth() + 1;
    const curDay = dateObj.getDate();

    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    const isHoliday = isPeruvianBankHoliday(curMonth, curDay);

    if (isWeekend || isHoliday) {
      wasAdjusted = true;
      dateObj.setDate(dateObj.getDate() + 1);
    } else {
      break;
    }
  }

  const finalY = dateObj.getFullYear();
  const finalM = (dateObj.getMonth() + 1).toString().padStart(2, '0');
  const finalD = dateObj.getDate().toString().padStart(2, '0');
  const daysMap = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  return {
    originalDate: dateStr,
    adjustedDate: `${finalY}-${finalM}-${finalD}`,
    wasAdjusted,
    originalDayOfWeek: daysMap[originalDay]
  };
}

/**
 * Traslada una fecha al día hábil bancario anterior si cae sábado, domingo o feriado oficial
 * (regla estándar bancaria para el corte contable de facturación de tarjetas de crédito)
 */
export function adjustToPreviousBusinessDay(dateStr: string): {
  originalDate: string;
  adjustedDate: string;
  wasAdjusted: boolean;
  originalDayOfWeek?: string;
} {
  if (!dateStr || !dateStr.includes('-')) {
    return { originalDate: dateStr, adjustedDate: dateStr, wasAdjusted: false };
  }

  const [yStr, mStr, dStr] = dateStr.split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  const d = parseInt(dStr, 10);

  // Usar las 12:00 para evitar desajustes por horario de verano o zonas horarias
  const dateObj = new Date(y, m - 1, d, 12, 0, 0);
  const originalDay = dateObj.getDay();
  let wasAdjusted = false;

  while (true) {
    const dayOfWeek = dateObj.getDay(); // 0 = Domingo, 6 = Sábado
    const curMonth = dateObj.getMonth() + 1;
    const curDay = dateObj.getDate();

    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    const isHoliday = isPeruvianBankHoliday(curMonth, curDay);

    if (isWeekend || isHoliday) {
      wasAdjusted = true;
      dateObj.setDate(dateObj.getDate() - 1);
    } else {
      break;
    }
  }

  const finalY = dateObj.getFullYear();
  const finalM = (dateObj.getMonth() + 1).toString().padStart(2, '0');
  const finalD = dateObj.getDate().toString().padStart(2, '0');
  const daysMap = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  return {
    originalDate: dateStr,
    adjustedDate: `${finalY}-${finalM}-${finalD}`,
    wasAdjusted,
    originalDayOfWeek: daysMap[originalDay]
  };
}

/**
 * Calcula el Impuesto a las Transacciones Financieras (ITF) en Perú (0.005%)
 * según el TUO de la Ley N° 28194 y la regla oficial de redondeo bancario de la SBS / SUNAT:
 * 1. Multiplica el monto por la alícuota 0.00005 (0.005%).
 * 2. Trunca a 2 decimales (elimina el 3er decimal en adelante).
 * 3. Si el 2do decimal es >= 5, ajusta a 5 céntimos; si es < 5, ajusta a 0 céntimos.
 * 4. Por efecto del redondeo, toda operación menor a S/ 1,000.00 genera S/ 0.00 de ITF.
 */
export function calculateItf(amount: number): number {
  if (!amount || isNaN(amount) || amount < 1000) return 0;
  const raw = amount * 0.00005;
  const truncated = Math.floor(raw * 100) / 100;
  const secondDecimal = Math.round((truncated * 100) % 10);
  const integerAndTenths = Math.floor(truncated * 10) / 10;
  
  return secondDecimal >= 5 
    ? Math.round((integerAndTenths + 0.05) * 100) / 100 
    : Math.round(integerAndTenths * 100) / 100;
}

/**
 * Retorna la fecha exacta de corte de facturación para un año y mes dados,
 * ajustando al día hábil anterior si cae sábado, domingo o feriado oficial bancario.
 */
export function getEffectiveBillingCloseDate(
  year: number,
  month: number,
  billingCloseDay: number,
  adjustPriorBusinessDay: boolean = true
): {
  nominalDate: string;
  effectiveDate: string;
  wasAdjusted: boolean;
  originalDayOfWeek?: string;
} {
  const maxDays = getDaysInMonth(year, month);
  const clampedDay = Math.min(billingCloseDay, maxDays);
  const mStr = month.toString().padStart(2, '0');
  const dStr = clampedDay.toString().padStart(2, '0');
  const nominalDate = `${year}-${mStr}-${dStr}`;

  if (!adjustPriorBusinessDay) {
    return {
      nominalDate,
      effectiveDate: nominalDate,
      wasAdjusted: false
    };
  }

  const adjustment = adjustToPreviousBusinessDay(nominalDate);
  return {
    nominalDate,
    effectiveDate: adjustment.adjustedDate,
    wasAdjusted: adjustment.wasAdjusted,
    originalDayOfWeek: adjustment.originalDayOfWeek
  };
}

export interface DueDateDetail {
  nominalDueDate: string;
  dueDate: string;
  wasAdjusted: boolean;
  originalDayOfWeek?: string;
  nominalCloseDate?: string;
  effectiveCloseDate?: string;
  closeWasAdjusted?: boolean;
  closeOriginalDayOfWeek?: string;
  belongsToNextCycle?: boolean;
}

/**
 * Retorna la cantidad real de días en un mes específico (1-12) y año dado
 * Ej: Febrero 2026 -> 28, Febrero 2024 -> 29, Abril -> 30, Enero -> 31
 */
export function getDaysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/**
 * Días de calendario desde hoy (fecha local) hasta una fecha AAAA-MM-DD:
 * 0 = hoy, 1 = mañana, negativo = ya pasó. No depende de la hora del día ni de
 * la zona horaria (una fecha sin hora no se interpreta como medianoche UTC).
 */
export function daysUntilDate(dateStr: string, from: Date = new Date()): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(y, m - 1, d);
  const today = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  return Math.round((target.getTime() - today.getTime()) / 86400000);
}

/**
 * Obtiene las fechas bancarias reales de un ciclo de facturación (fecha de corte,
 * fecha de inicio y fecha de vencimiento) a partir de la tarjeta y el mes de vencimiento (YYYY-MM).
 */
export function getCardCycleBillingDates(
  dueYearMonth: string,
  card: PaymentMethod
): {
  closeDate: string;
  startDate: string;
  dueDate: string;
  closeMonthKey: string;
} {
  const [yStr, mStr] = dueYearMonth.split('-');
  const dueYear = parseInt(yStr, 10);
  const dueMonth = parseInt(mStr, 10);
  const corte = card.billingCloseDay || 26;
  const pago = card.paymentDueDay || corte;

  // Si pago <= corte, el corte se dio en el mes anterior al mes de vencimiento
  let closeYear = dueYear;
  let closeMonth = dueMonth;
  if (pago <= corte) {
    closeMonth = dueMonth === 1 ? 12 : dueMonth - 1;
    closeYear = dueMonth === 1 ? dueYear - 1 : dueYear;
  }

  const closeInfo = getEffectiveBillingCloseDate(closeYear, closeMonth, corte);
  const closeDate = closeInfo.effectiveDate;
  const closeMonthKey = `${closeYear}-${closeMonth.toString().padStart(2, '0')}`;

  // El corte previo (inicio del ciclo) ocurrió el mes anterior a closeMonth
  let prevCloseYear = closeMonth === 1 ? closeYear - 1 : closeYear;
  let prevCloseMonth = closeMonth === 1 ? 12 : closeMonth - 1;
  const prevCloseInfo = getEffectiveBillingCloseDate(prevCloseYear, prevCloseMonth, corte);

  // La fecha de inicio es el día calendario siguiente al corte anterior
  const [py, pm, pd] = prevCloseInfo.effectiveDate.split('-').map(Number);
  const startDt = new Date(py, pm - 1, pd, 12, 0, 0);
  startDt.setDate(startDt.getDate() + 1);
  const startYear = startDt.getFullYear();
  const startMonthStr = (startDt.getMonth() + 1).toString().padStart(2, '0');
  const startDayStr = startDt.getDate().toString().padStart(2, '0');
  const startDate = `${startYear}-${startMonthStr}-${startDayStr}`;

  // Fecha límite de pago nominal ajustada a día hábil bancario
  const maxDaysDue = getDaysInMonth(dueYear, dueMonth);
  const effPayDay = Math.min(pago, maxDaysDue);
  const rawDueDate = `${dueYear}-${dueMonth.toString().padStart(2, '0')}-${effPayDay.toString().padStart(2, '0')}`;
  const dueDate = adjustToNextBusinessDay(rawDueDate).adjustedDate;

  return { closeDate, startDate, dueDate, closeMonthKey };
}

/**
 * Ajusta un día objetivo (ej. 29, 30, 31) al número máximo de días del mes.
 * Si el usuario programó el día 31 y el mes tiene 28, retorna 28.
 */
export function getEffectiveDayOfMonth(year: number, month: number, targetDay: number): number {
  const maxDays = getDaysInMonth(year, month);
  return Math.max(1, Math.min(targetDay, maxDays));
}

/**
 * Extrae o infiere el día ancla original de un gasto recurrente.
 * 1. Prioridad: notas con [anchorDay:XX].
 * 2. Si no existe en notas, busca en el historial completo de transacciones de la misma suscripción
 *    (misma descripción y categoría) el día de cobro en meses de 30 o 31 días.
 * 3. Si no hay historial o el día actual no es fin de mes de febrero, usa el día de dateStr.
 */
export function resolveTransactionAnchorDay(
  dateStr: string,
  notes?: string,
  history?: Transaction[],
  description?: string,
  categoryId?: string
): number {
  if (notes) {
    const match = notes.match(/\[anchorDay:(\d+)\]/);
    if (match && match[1]) {
      const parsed = parseInt(match[1], 10);
      if (parsed >= 1 && parsed <= 31) return parsed;
    }
  }

  // Si tenemos historial, buscar si en otros meses tenía un día de cobro de fin de mes (ej. 30 o 31)
  if (history && description) {
    const normDesc = description.trim().toLowerCase();
    const matches = history.filter(t =>
      t.isFixedSubscription &&
      t.description.trim().toLowerCase() === normDesc &&
      (!categoryId || t.categoryId === categoryId)
    );
    for (const m of matches) {
      if (m.anchorDay && m.anchorDay >= 1 && m.anchorDay <= 31) {
        return m.anchorDay;
      }
      if (m.notes) {
        const match = m.notes.match(/\[anchorDay:(\d+)\]/);
        if (match && match[1]) {
          const parsed = parseInt(match[1], 10);
          if (parsed >= 1 && parsed <= 31) return parsed;
        }
      }
      if (m.date) {
        const p = m.date.split('-');
        if (p.length === 3) {
          const d = parseInt(p[2], 10);
          if (d >= 29) return d;
        }
      }
    }
  }

  if (dateStr) {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const parsed = parseInt(parts[2], 10);
      if (parsed >= 1 && parsed <= 31) return parsed;
    }
  }
  return 30;
}

/**
 * Calcula la fecha ISO (YYYY-MM-DD) para un gasto recurrente en un año y mes objetivo,
 * respetando el día ancla (ej. si el ancla es 30, en febrero retorna día 28, pero en marzo vuelve al 30).
 */
export function computeRecurringDate(year: number, month: number, anchorDay: number): string {
  const safeDay = getEffectiveDayOfMonth(year, month, anchorDay);
  const mStr = month.toString().padStart(2, '0');
  const dStr = safeDay.toString().padStart(2, '0');
  return `${year}-${mStr}-${dStr}`;
}

/**
 * Devuelve la fecha ISO exacta del último día del mes: YYYY-MM-DD
 */
export function getEndOfMonthDate(year: number, month: number): string {
  const maxDays = getDaysInMonth(year, month);
  const mStr = month.toString().padStart(2, '0');
  const dStr = maxDays.toString().padStart(2, '0');
  return `${year}-${mStr}-${dStr}`;
}

/**
 * Convierte cualquier fecha (YYYY-MM-DD o ISO timestamp) al formato legible DD/MM/YYYY
 */
export function formatDisplayDate(dateStr?: string | null, fallback: string = 'Sin fecha'): string {
  if (!dateStr || typeof dateStr !== 'string') return fallback;
  const str = dateStr.trim();
  if (!str) return fallback;

  // Si ya viene en formato DD/MM/YYYY o DD-MM-YYYY
  if (/^\d{2}[\/-]\d{2}[\/-]\d{4}/.test(str)) {
    return str.replace(/-/g, '/');
  }

  // Extraer la porción de fecha (ignorar hora, T, zona horaria)
  const dateOnly = str.split('T')[0].split(' ')[0];
  const parts = dateOnly.split('-');
  if (parts.length === 3 && parts[0].length === 4) {
    const [y, m, d] = parts;
    const day = d.padStart(2, '0');
    const month = m.padStart(2, '0');
    return `${day}/${month}/${y}`;
  }

  return str;
}

/**
 * Calcula la fecha de pago real según el ciclo de facturación de la tarjeta y ajusta a días hábiles
 * - Corte de facturación: si cae sábado, domingo o feriado bancario, se traslada al día hábil anterior.
 * - Fecha límite de pago: si cae sábado, domingo o feriado, se traslada al siguiente día hábil.
 */
export function calculatePaymentDueDate(
  dateStr: string,
  method?: PaymentMethod,
  adjustBusinessDay: boolean = true
): string {
  if (!method || method.type !== 'credit' || !method.billingCloseDay) {
    return dateStr;
  }

  const [yStr, mStr] = dateStr.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10); // 1-12

  const corte = method.billingCloseDay;
  const pago = method.paymentDueDay || corte;

  // 1. Determinar fecha de cierre de facturación nominal y efectiva
  const closeInfo = getEffectiveBillingCloseDate(year, month, corte);

  let cierreYear = year;
  let cierreMonth = month;

  const txDay = parseInt(dateStr.split('-')[2], 10);
  const maxDays = getDaysInMonth(year, month);
  const effectiveCorteDay = Math.min(corte, maxDays);

  // Si la compra ocurrió estrictamente después de la fecha efectiva de corte:
  // - Si fue en el día nominal de corte o después (txDay >= effectiveCorteDay), entra al ciclo siguiente
  //   (ej. compra hoy sábado 26 cuando el corte bancario fue el viernes 25, ganando un mes).
  // - Si fue antes del día nominal de corte (txDay < effectiveCorteDay, ej. cobro del día 25 cuando
  //   el corte nominal es 26 y se adelantó por feriado de Navidad al 24), se mantiene
  //   en el ciclo del mes actual.
  if (dateStr > closeInfo.effectiveDate && txDay >= effectiveCorteDay) {
    cierreMonth += 1;
    if (cierreMonth > 12) {
      cierreMonth = 1;
      cierreYear += 1;
    }
  }

  // 2. Determinar fecha límite de pago
  let dueYear = cierreYear;
  let dueMonth = cierreMonth;

  if (pago <= corte) {
    // El pago vence en el mes siguiente al cierre
    dueMonth += 1;
    if (dueMonth > 12) {
      dueMonth = 1;
      dueYear += 1;
    }
  }

  // Ajustar si el día excede el fin de mes (ej. día 30 en febrero)
  const daysInDueMonth = getDaysInMonth(dueYear, dueMonth);
  const finalDay = Math.min(pago, daysInDueMonth);

  const finalMonthStr = dueMonth.toString().padStart(2, '0');
  const finalDayStr = finalDay.toString().padStart(2, '0');
  const rawDueDate = `${dueYear}-${finalMonthStr}-${finalDayStr}`;

  if (adjustBusinessDay) {
    return adjustToNextBusinessDay(rawDueDate).adjustedDate;
  }

  return rawDueDate;
}

/**
 * Retorna detalles ampliados del vencimiento (fecha nominal vs ajustada por día hábil,
 * así como la fecha de corte efectiva ajustada al día hábil anterior).
 */
export function calculatePaymentDueDateDetail(
  dateStr: string,
  method?: PaymentMethod
): DueDateDetail {
  if (!method || method.type !== 'credit' || !method.billingCloseDay) {
    return {
      nominalDueDate: dateStr,
      dueDate: dateStr,
      wasAdjusted: false
    };
  }

  const [yStr, mStr, dStr] = dateStr.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  const txDay = parseInt(dStr, 10);
  const maxDays = getDaysInMonth(year, month);
  const effectiveCorteDay = Math.min(method.billingCloseDay, maxDays);

  const closeInfo = getEffectiveBillingCloseDate(year, month, method.billingCloseDay);
  const belongsToNextCycle = dateStr > closeInfo.effectiveDate && txDay >= effectiveCorteDay;

  const nominalDueDate = calculatePaymentDueDate(dateStr, method, false);
  const adjustment = adjustToNextBusinessDay(nominalDueDate);

  return {
    nominalDueDate,
    dueDate: adjustment.adjustedDate,
    wasAdjusted: adjustment.wasAdjusted,
    originalDayOfWeek: adjustment.originalDayOfWeek,
    nominalCloseDate: closeInfo.nominalDate,
    effectiveCloseDate: closeInfo.effectiveDate,
    closeWasAdjusted: closeInfo.wasAdjusted,
    closeOriginalDayOfWeek: closeInfo.originalDayOfWeek,
    belongsToNextCycle
  };
}

/**
 * Asesor Inteligente: Evalúa qué tarjeta conviene usar hoy para maximizar crédito gratis
 */
export function getBestCardRecommendation(
  cards: PaymentMethod[],
  referenceDate: Date = new Date(),
  utilizationByCard: Record<string, number> = {},
  options: {
    /** Sueldo con el que se cierra un faltante previsto (YYYY-MM-DD). Una tarjeta cuyo
     *  pago de hoy venza antes o ese mismo día sumaría a ese faltante. */
    gapEndDate?: string | null;
  } = {}
): {
  recommendedCard?: PaymentMethod;
  creditDays: number;
  reason: string;
  allRanked: { card: PaymentMethod; creditDays: number; daysUntilClose: number; utilization: number; dueDate: string; dueInGap: boolean }[];
} {
  const { gapEndDate = null } = options;
  const creditCards = cards.filter(c => c.type === 'credit' && c.isActive && c.billingCloseDay);
  if (creditCards.length === 0) {
    return {
      creditDays: 0,
      reason: 'Sin tarjetas de crédito activas registradas.',
      allRanked: []
    };
  }

  const todayYear = referenceDate.getFullYear();
  const todayMonth = (referenceDate.getMonth() + 1).toString().padStart(2, '0');
  const todayDay = referenceDate.getDate().toString().padStart(2, '0');
  const todayStr = `${todayYear}-${todayMonth}-${todayDay}`;

  const evaluated = creditCards.map(card => {
    const dueDateStr = calculatePaymentDueDate(todayStr, card);
    const creditDays = Math.max(0, daysUntilDate(dueDateStr, referenceDate));

    // Días hasta el próximo corte considerando ajuste a día hábil anterior
    const curYear = referenceDate.getFullYear();
    const curMonth = referenceDate.getMonth() + 1; // 1-12
    const closeThisMonth = getEffectiveBillingCloseDate(curYear, curMonth, card.billingCloseDay || 1);

    let nextEffectiveCloseDateStr = closeThisMonth.effectiveDate;
    if (todayStr > closeThisMonth.effectiveDate) {
      let nextMonthYear = curYear;
      let nextMonth = curMonth + 1;
      if (nextMonth > 12) {
        nextMonth = 1;
        nextMonthYear += 1;
      }
      const closeNextMonth = getEffectiveBillingCloseDate(nextMonthYear, nextMonth, card.billingCloseDay || 1);
      nextEffectiveCloseDateStr = closeNextMonth.effectiveDate;
    }
    const daysUntilClose = Math.max(0, daysUntilDate(nextEffectiveCloseDateStr, referenceDate));

    const utilization = Math.max(0, Math.min(100, utilizationByCard[card.id] ?? 0));
    const dueInGap = !!gapEndDate && dueDateStr <= gapEndDate;

    return {
      card,
      creditDays,
      daysUntilClose,
      utilization,
      dueDate: dueDateStr,
      dueInGap
    };
  });

  // Orden: primero las tarjetas con utilización sana (una tarjeta casi al tope no
  // conviene para cuidar el historial crediticio ni cabría el consumo); dentro de
  // cada grupo, la que da más días de crédito sin intereses; a igualdad, la de
  // menor utilización. Si hay un faltante previsto antes del sueldo, van al final las
  // tarjetas cuyo pago de hoy vencería dentro de ese tramo (lo agrandarían).
  evaluated.sort((a, b) => {
    const aRisky = a.utilization >= 80 ? 1 : 0;
    const bRisky = b.utilization >= 80 ? 1 : 0;
    if (aRisky !== bRisky) return aRisky - bRisky;
    if (a.dueInGap !== b.dueInGap) return a.dueInGap ? 1 : -1;
    if (b.creditDays !== a.creditDays) return b.creditDays - a.creditDays;
    return a.utilization - b.utilization;
  });

  const best = evaluated[0];
  const [, dueM, dueD] = best.dueDate.split('-');
  const afterSalary = !!gapEndDate && best.dueDate > gapEndDate;
  let reason = `Lo que compres hoy lo pagas el ${dueD}/${dueM}${afterSalary ? ', después de tu sueldo' : ''}.`;
  const usedPct = Math.round(best.utilization);
  if (best.utilization >= 80) {
    reason += ` Ya usas el ${usedPct}% de la línea. Conviene pagar parte de lo que debes antes de seguir usándola.`;
  } else if (best.utilization > 30) {
    reason += ` Ya usas el ${usedPct}% de la línea.`;
  }

  return {
    recommendedCard: best.card,
    creditDays: best.creditDays,
    reason,
    allRanked: evaluated
  };
}

export interface DebitBalanceResult {
  currentDebitBalanceToday: number;
  projectedDebitBalanceMonthEnd: number;
  salariesReceivedToday: number;
  salariesPending: number;
  isSalaryCreditedToday: boolean;
  salaryPayDay: number;
  otherIncomesReceivedToday: number;
  otherIncomesPending: number;
  otherIncomesTotalMonth: number;
  /** Cobros a deudores con fecha de abono dentro del mes (total del mes). */
  collectedFromDebtors: number;
  /** Cobros a deudores del mes ya recibidos a la fecha de corte. */
  collectedFromDebtorsToday: number;
  debitExpensesPaidToday: number;
  debitExpensesPendingFuture: number;
  debitExpensesTotalMonth: number;
  debitExpenses: number;
  cardPaymentsPaidMonth: number;
  /** Abonos a tarjeta del mes con fecha hasta la fecha de corte (los que ya salieron). */
  cardPaymentsPaidToday: number;
  paidToCreditorsToday?: number;
  paidToCreditorsMonth?: number;
  borrowedCreditedToDebitToday?: number;
  borrowedCreditedToDebitMonth?: number;
}

/**
 * Calcula el Saldo Débito Real a la fecha actual de corte (ej. 09/09/2026)
 * Réplica matemática exacta de la fórmula P9 del Excel:
 * P5 + IF(hoy >= dia_sueldo, C5, 0) + C6 + N48 - SUMIFS(debito <= hoy) - N56
 */
export function calculateCurrentDebitBalance(
  initialBalance: number,
  salaries: { id: string; source: string; amount: number; payDay: number }[],
  otherIncomes: OtherIncome[],
  receivables: Receivable[],
  monthTransactions: Transaction[],
  debitMethodIds: string[],
  cardPaymentsThisMonthTotal: number,
  currentDateStr: string,
  payables: Payable[] = [],
  cardPaymentsPaidToday?: number
): DebitBalanceResult {
  // Un abono a tarjeta con fecha futura dentro del mes solo resta del proyectado,
  // igual que un gasto con débito; si no se informa, se asume todo ya pagado.
  const cardPaymentsToday = cardPaymentsPaidToday ?? cardPaymentsThisMonthTotal;
  const currentDay = parseInt(currentDateStr.split('-')[2], 10);
  const targetYM = currentDateStr.substring(0, 7);
  const [targetYear, targetMonth] = targetYM.split('-').map(Number);

  // 1. Sueldos: se acota el día de abono a los días reales del mes consultado
  let salariesReceivedToday = 0;
  let salariesPending = 0;
  const primarySalary = salaries[0] || { amount: 2126.49, payDay: 30 };
  const salaryPayDay = getEffectiveDayOfMonth(targetYear, targetMonth, primarySalary.payDay || 30);

  salaries.forEach(sal => {
    const effectivePayDay = getEffectiveDayOfMonth(targetYear, targetMonth, sal.payDay);
    if (currentDay >= effectivePayDay) {
      salariesReceivedToday += sal.amount;
    } else {
      salariesPending += sal.amount;
    }
  });

  const isSalaryCreditedToday = salariesPending === 0 && salariesReceivedToday > 0;

  // 2. Otros ingresos recibidos hasta la fecha
  let otherIncomesReceivedToday = 0;
  let otherIncomesTotalMonth = 0;
  otherIncomes.forEach(oi => {
    // Si es un ingreso legado generado por préstamo recibido (inc-loan-...), lo excluimos
    // para no duplicar con borrowedCreditedToDebitToday/borrowedCreditedToDebitMonth
    if (oi.id && oi.id.startsWith('inc-loan-')) return;
    otherIncomesTotalMonth += oi.amount;
    if (oi.receivedDate <= currentDateStr) {
      otherIncomesReceivedToday += oi.amount;
    }
  });

  // 3. Cobranzas a terceros: cada abono entra en el mes de SU fecha de cobro (no en
  // el mes en que se registró el préstamo), con paridad cambiaria en USD. Un abono
  // con fecha posterior a hoy solo suma al proyectado, igual que los ingresos extra.
  let collectedFromDebtors = 0;
  let collectedFromDebtorsToday = 0;
  receivables.forEach(r => {
    getReceivableCollectionEntries(r).forEach(entry => {
      if (!entry.date.startsWith(targetYM)) return;
      collectedFromDebtors += entry.amountPen;
      if (entry.isLegacy || entry.date <= currentDateStr) {
        collectedFromDebtorsToday += entry.amountPen;
      }
    });
  });

  // 3.b Deudas mías personales (Préstamos recibidos que entraron a débito, y pagos que hice)
  let borrowedCreditedToDebitToday = 0;
  let borrowedCreditedToDebitMonth = 0;
  let paidToCreditorsToday = 0;
  let paidToCreditorsMonth = 0;

  payables.forEach(p => {
    const isUsd = p.currency === 'USD';
    const exRate = p.exchangeRate || FALLBACK_USD_PEN_RATE;
    const orig = (isUsd && p.originalAmount) ? p.originalAmount : (p.originalAmount ?? p.totalAmount ?? 0);
    const penAmount = isUsd ? (p.amountPen || orig * exRate) : orig;

    if (p.isCreditedToDebit && p.issueDate.startsWith(targetYM)) {
      borrowedCreditedToDebitMonth += penAmount;
      if (p.issueDate <= currentDateStr) {
        borrowedCreditedToDebitToday += penAmount;
      }
    }
    (p.payments || []).forEach(pay => {
      if (pay.paymentDate.startsWith(targetYM)) {
        const payPen = isUsd ? pay.amountPaid * exRate : pay.amountPaid;
        paidToCreditorsMonth += payPen;
        if (pay.paymentDate <= currentDateStr) {
          paidToCreditorsToday += payPen;
        }
      }
    });
  });

  // 4. Gastos con Débito o Efectivo (los reembolsos descuentan gasto)
  const debitTxs = monthTransactions.filter(t =>
    debitMethodIds.includes(t.paymentMethodId) ||
    (debitMethodIds.length > 0 && (t.paymentMethodId === 'pm-1' || t.paymentMethodId === 'pm-deb-1'))
  );
  let debitExpensesPaidToday = 0;
  let debitExpensesPendingFuture = 0;

  debitTxs.forEach(t => {
    const netAmount = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
    if (t.date <= currentDateStr) {
      debitExpensesPaidToday += netAmount;
    } else {
      debitExpensesPendingFuture += netAmount;
    }
  });

  const debitExpensesTotalMonth = debitExpensesPaidToday + debitExpensesPendingFuture;

  // 5. Saldo Débito HOY (Fórmula P9 Excel + Préstamos Personales)
  const currentDebitBalanceToday =
    initialBalance +
    salariesReceivedToday +
    otherIncomesReceivedToday +
    collectedFromDebtorsToday +
    borrowedCreditedToDebitToday -
    debitExpensesPaidToday -
    paidToCreditorsToday -
    cardPaymentsToday;

  // 6. Saldo Débito Proyectado a Fin de Mes (al cobrar el sueldo y pagar restantes)
  const totalSalaries = salaries.reduce((acc, curr) => acc + curr.amount, 0);
  const totalIncomesMonth = totalSalaries + otherIncomesTotalMonth;
  const projectedDebitBalanceMonthEnd =
    initialBalance +
    totalIncomesMonth +
    collectedFromDebtors +
    borrowedCreditedToDebitMonth -
    debitExpensesTotalMonth -
    paidToCreditorsMonth -
    cardPaymentsThisMonthTotal;

  return {
    currentDebitBalanceToday,
    projectedDebitBalanceMonthEnd,
    salariesReceivedToday,
    salariesPending,
    isSalaryCreditedToday,
    salaryPayDay,
    otherIncomesReceivedToday,
    otherIncomesPending: Math.max(0, otherIncomesTotalMonth - otherIncomesReceivedToday),
    otherIncomesTotalMonth,
    collectedFromDebtors,
    collectedFromDebtorsToday,
    debitExpensesPaidToday,
    debitExpensesPendingFuture,
    debitExpensesTotalMonth,
    debitExpenses: debitExpensesTotalMonth,
    cardPaymentsPaidMonth: cardPaymentsThisMonthTotal,
    cardPaymentsPaidToday: cardPaymentsToday,
    paidToCreditorsToday,
    paidToCreditorsMonth,
    borrowedCreditedToDebitToday,
    borrowedCreditedToDebitMonth
  };
}

export interface ReceivableCollectionEntry {
  /** Registro de abono efectivo (con el monto ya acotado al total cobrado). */
  payment: ReceivablePayment;
  /** Fecha del abono (YYYY-MM-DD). */
  date: string;
  /** Monto en la moneda del préstamo. */
  amount: number;
  /** Contravalor en soles. */
  amountPen: number;
  /** Cobro antiguo sin fecha propia: se atribuye al mes de respaldo. */
  isLegacy: boolean;
}

/**
 * Cobros efectivos de un préstamo, cada uno con su fecha real de abono.
 *
 * `paidAmount` es el total autoritativo de lo cobrado. Los abonos del historial se
 * asignan del más antiguo al más reciente hasta cubrir ese total; si sobra historial
 * (filas que quedaron al revertir un cobro antes de sincronizar) se ignora. Si falta
 * (préstamos cobrados antes de que existiera receivable_payments, sin fecha propia)
 * el resto se fija a una única fecha de respaldo, vencimiento pactado → creación →
 * préstamo, para que se cuente una sola vez y no en cada mes que se visita.
 * Es la única fuente de verdad que comparten el saldo de débito, Movimientos y el
 * desglose de préstamos, para que el cobro aparezca en el mismo mes en todas partes.
 */
export function getReceivableCollectionEntries(r: Receivable): ReceivableCollectionEntry[] {
  const total = Math.max(0, r.paidAmount || 0);
  if (total <= 0.005) return [];

  const isUsd = r.currency === 'USD';
  const exRate = r.exchangeRate || FALLBACK_USD_PEN_RATE;
  const toPen = (amt: number) => (isUsd ? amt * exRate : amt);

  const sorted = [...(r.payments || [])]
    .map(p => ({ p, date: (p.paymentDate || '').split('T')[0] }))
    .filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.p.createdAt || '').localeCompare(b.p.createdAt || ''));

  const entries: ReceivableCollectionEntry[] = [];
  let pending = total;
  for (const { p, date } of sorted) {
    if (pending <= 0.005) break;
    const raw = p.amount || p.amountPaid || 0;
    const amount = Math.round(Math.min(raw, pending) * 100) / 100;
    if (amount <= 0.005) continue;
    entries.push({ payment: { ...p, amount, amountPaid: amount }, date, amount, amountPen: toPen(amount), isLegacy: false });
    pending -= amount;
  }

  if (pending > 0.005) {
    const date = (r.dueDate || r.createdAt || r.loanDate || '').split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const amount = Math.round(pending * 100) / 100;
      entries.push({
        payment: {
          id: `legacy-${r.id}`,
          receivableId: r.id,
          amount,
          amountPaid: amount,
          paymentDate: date,
          notes: 'Cobro registrado'
        },
        date,
        amount,
        amountPen: toPen(amount),
        isLegacy: true
      });
    }
  }

  return entries.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Determina si un pago a tarjeta es una amortización extraordinaria / prepago de compras en cuotas.
 * Estos abonos impactan directamente el capital del plan (reduciendo o eliminando cuotas en transactions)
 * y no constituyen abonos a ciclos de facturación rotativos/ordinarios.
 */
export function isInstallmentPrepayment(p: { targetMonth?: string; notes?: string }): boolean {
  if (p.targetMonth && p.targetMonth.startsWith('INSTALLMENT_PLAN:')) return true;
  if (typeof p.notes === 'string' && (p.notes.includes('[prepago:') || p.notes.includes('[target:INSTALLMENT_PLAN:'))) return true;
  return false;
}

/**
 * Amortización y cobertura de facturación de tarjetas de crédito.
 * 
 * Vincula los abonos realizados a las tarjetas con los vencimientos de ciclo bancario,
 * soportando tanto imputación explícita (targetMonth) como amortización cronológica (FIFO).
 * Resuelve la discrepancia de timing cuando un abono se realiza a fin de mes (ej. 30 de septiembre)
 * para cubrir el estado de cuenta que vence el mes siguiente (ej. 15 de octubre).
 */
export function computeCardBillingAmortization(params: {
  transactions: Transaction[];
  cardPayments: CardPayment[];
  paymentMethods: PaymentMethod[];
}): CardAmortizationSchedule {
  const { transactions, cardPayments, paymentMethods } = params;
  const isMonthKey = (k: string) => /^\d{4}-\d{2}$/.test(k);
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const creditCards = paymentMethods.filter(p => p.type === 'credit');

  const byCardAndMonth = new Map<string, CardMonthCoverage>();
  const unpaidPenByMonth = new Map<string, number>();
  const unpaidUsdByMonth = new Map<string, number>();
  const unpaidTotalPenByMonth = new Map<string, number>();
  const unpaidUsdInPenByMonth = new Map<string, number>();
  // Parte impaga que ya está en un estado de cuenta cerrado (facturada), por mes de vencimiento
  const unpaidBilledTotalPenByMonth = new Map<string, number>();
  const billedPenByMonth = new Map<string, number>();
  const billedUsdByMonth = new Map<string, number>();
  const paidInAdvanceByMonth = new Map<string, number>();
  const pendingCyclesByCard = new Map<string, CardPendingCycle[]>();

  const MONTH_NAMES_LOCAL = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];

  creditCards.forEach(card => {
    // 1. Filtrar transacciones de esta tarjeta
    const cardTxs = transactions.filter(t => {
      if (t.paymentMethodId === card.id) return true;
      const aliased = paymentMethods.find(p => p.id === t.paymentMethodId);
      return !!aliased && aliased.name.toLowerCase() === card.name.toLowerCase();
    });

    // 2. Agrupar consumos facturados por ciclo de facturación y mes de vencimiento
    interface CycleBucket {
      monthKey: string;
      dueDate: string;
      closeDate: string;
      startDate: string;
      billedPen: number;
      billedUsd: number;
      billedUsdInPen: number;
      coveredPen: number;
      coveredUsd: number;
      paidInAdvancePen: number;
      paidInMonthPen: number;
      txCount: number;
    }

    const bucketsMap = new Map<string, CycleBucket>();

    cardTxs.forEach(t => {
      const netPen = t.isRefund ? -Math.abs(t.amountPen || 0) : (t.amountPen || 0);
      const netUsd = t.isRefund ? -Math.abs(t.originalAmount || 0) : (t.originalAmount || 0);
      const dd = t.paymentDueDate || (card.billingCloseDay ? calculatePaymentDueDate(t.date, card) : t.date) || '';
      const mk = dd.slice(0, 7);
      if (!isMonthKey(mk)) return;

      let b = bucketsMap.get(mk);
      if (!b) {
        const cycleDates = getCardCycleBillingDates(mk, card);
        b = {
          monthKey: mk,
          dueDate: dd || cycleDates.dueDate,
          closeDate: cycleDates.closeDate,
          startDate: cycleDates.startDate,
          billedPen: 0,
          billedUsd: 0,
          billedUsdInPen: 0,
          coveredPen: 0,
          coveredUsd: 0,
          paidInAdvancePen: 0,
          paidInMonthPen: 0,
          txCount: 0
        };
        bucketsMap.set(mk, b);
      }
      b.txCount += 1;
      if (t.currency === 'USD') {
        b.billedUsd += netUsd;
        b.billedUsdInPen += netPen;
      } else {
        b.billedPen += netPen;
      }
      if (dd && dd > b.dueDate) {
        b.dueDate = dd;
      }
    });

    // 3. Filtrar abonos de esta tarjeta (excluyendo reembolsos, créditos de banco y amortizaciones extraordinarias de cuotas)
    const validPayments = cardPayments
      .filter(p => {
        if (p.sourceType === 'MERCHANT_REFUND' || p.sourceType === 'BANK_CREDIT') return false;
        if (isInstallmentPrepayment(p)) return false; // Amortizaciones de cuotas ya reducen directamente el cronograma en transactions
        if (p.paymentMethodId === card.id) return true;
        const aliased = paymentMethods.find(pm => pm.id === p.paymentMethodId);
        return !!aliased && aliased.name.toLowerCase() === card.name.toLowerCase();
      })
      .sort((a, b) => a.paymentDate.localeCompare(b.paymentDate) || (a.id || '').localeCompare(b.id || ''));

    // Estructurar array de pagos con saldo disponible para amortizar
    const paymentRem = validPayments.map(p => {
      const isUsd = p.currency === 'USD';
      const nom = p.originalAmount !== undefined ? p.originalAmount : p.amountPaid;
      const pen = p.amountPen !== undefined
        ? p.amountPen
        : (isUsd && p.exchangeRate ? Math.round(nom * p.exchangeRate * 100) / 100 : p.amountPaid);
      return {
        raw: p,
        isUsd,
        remPen: !isUsd ? Math.max(0, pen) : 0,
        remUsd: isUsd ? Math.max(0, nom) : 0,
        // TC del abono en dólares (para convertir su excedente a soles)
        rate: isUsd && p.exchangeRate && p.exchangeRate > 1 ? p.exchangeRate : 0,
        targetMonth: p.targetMonth && isMonthKey(p.targetMonth) ? p.targetMonth : null,
        paymentDate: p.paymentDate
      };
    });
    type PaymentRem = (typeof paymentRem)[number];

    // TC de los consumos en dólares del ciclo (el mismo con que la app valoriza esa deuda)
    const cycleUsdRateOf = (b: CycleBucket) =>
      b.billedUsd > 0.005 && b.billedUsdInPen > 0 ? b.billedUsdInPen / b.billedUsd : FALLBACK_USD_PEN_RATE;

    const trackPen = (b: CycleBucket, pPayMonth: string, pen: number) => {
      if (pPayMonth < b.monthKey) b.paidInAdvancePen += pen;
      else b.paidInMonthPen += pen;
    };

    // Aplica un abono a un ciclo: primero a la deuda en su misma moneda y, si sobra,
    // a la deuda en la otra moneda del MISMO ciclo, convirtiendo (como hace el banco
    // con un pago en soles cuando también hay deuda en dólares).
    const applyToBucket = (p: PaymentRem, b: CycleBucket) => {
      const pPayMonth = p.paymentDate.slice(0, 7);

      if (p.isUsd && p.remUsd > 0.005) {
        const neededUsd = Math.max(0, b.billedUsd - b.coveredUsd);
        const appliedUsd = Math.min(neededUsd, p.remUsd);
        b.coveredUsd += appliedUsd;
        p.remUsd -= appliedUsd;
      }
      if (!p.isUsd && p.remPen > 0.005) {
        const neededPen = Math.max(0, b.billedPen - b.coveredPen);
        const appliedPen = Math.min(neededPen, p.remPen);
        b.coveredPen += appliedPen;
        p.remPen -= appliedPen;
        trackPen(b, pPayMonth, appliedPen);
      }

      // Excedente en soles -> deuda en dólares del ciclo
      if (!p.isUsd && p.remPen > 0.005) {
        const neededUsd = Math.max(0, b.billedUsd - b.coveredUsd);
        if (neededUsd > 0.005) {
          const rate = cycleUsdRateOf(b);
          const appliedPen = Math.min(p.remPen, round2(neededUsd * rate));
          b.coveredUsd += appliedPen / rate;
          p.remPen -= appliedPen;
          trackPen(b, pPayMonth, appliedPen);
        }
      }
      // Excedente en dólares -> deuda en soles del ciclo
      if (p.isUsd && p.remUsd > 0.005) {
        const neededPen = Math.max(0, b.billedPen - b.coveredPen);
        if (neededPen > 0.005) {
          const rate = p.rate || cycleUsdRateOf(b);
          const appliedUsd = Math.min(p.remUsd, neededPen / rate);
          b.coveredPen += appliedUsd * rate;
          p.remUsd -= appliedUsd;
          trackPen(b, pPayMonth, appliedUsd * rate);
        }
      }
    };

    // PASO 1: Imputación explícita (pagos que especifican targetMonth)
    paymentRem.forEach(p => {
      if (!p.targetMonth) return;
      const b = bucketsMap.get(p.targetMonth);
      if (!b) return;
      applyToBucket(p, b);
    });

    const sortedBuckets = Array.from(bucketsMap.values()).sort((a, b) => a.monthKey.localeCompare(b.monthKey));

    // PASO 1.b: Imputación heurística inteligente por coincidencia de monto exacto de ciclo facturado
    // Si un pago no especificó targetMonth (ej. pagos automáticos legados o registros sin tag),
    // pero su monto coincide al céntimo (<= 0.01) con lo pendiente o con el total facturado de un ciclo cerrado,
    // se asocia con prioridad a ese ciclo para evitar que discrepancias menores pasadas (ej. redondeos o faltantes de S/ 0.99)
    // desvíen o contaminen el pago completo del ciclo actual.
    paymentRem.forEach(p => {
      if (p.targetMonth) return;
      if (p.remPen <= 0.005 && p.remUsd <= 0.005) return;

      const pPayMonth = p.paymentDate.slice(0, 7);

      for (const b of sortedBuckets) {
        if (!p.isUsd && p.remPen > 0.005) {
          const neededPen = round2(Math.max(0, b.billedPen - b.coveredPen));
          const isExactMatch = neededPen > 0.005 && (Math.abs(p.remPen - neededPen) <= 0.01 || Math.abs(p.remPen - b.billedPen) <= 0.01);
          if (isExactMatch) {
            const appliedPen = Math.min(neededPen, p.remPen);
            b.coveredPen += appliedPen;
            p.remPen -= appliedPen;

            if (pPayMonth < b.monthKey) {
              b.paidInAdvancePen += appliedPen;
            } else {
              b.paidInMonthPen += appliedPen;
            }
            break;
          }
        }

        if (p.isUsd && p.remUsd > 0.005) {
          const neededUsd = round2(Math.max(0, b.billedUsd - b.coveredUsd));
          const isExactMatch = neededUsd > 0.005 && (Math.abs(p.remUsd - neededUsd) <= 0.01 || Math.abs(p.remUsd - b.billedUsd) <= 0.01);
          if (isExactMatch) {
            const appliedUsd = Math.min(neededUsd, p.remUsd);
            b.coveredUsd += appliedUsd;
            p.remUsd -= appliedUsd;
            break;
          }
        }
      }
    });

    // PASO 2: Amortización cronológica FIFO (pagos sin targetMonth o remanentes)

    // Ciclo por ciclo, del más antiguo al más reciente: cada ciclo se cubre completo
    // (en ambas monedas) antes de pasar al siguiente.
    paymentRem.forEach(p => {
      if (p.remPen <= 0.005 && p.remUsd <= 0.005) return;
      for (const b of sortedBuckets) {
        applyToBucket(p, b);
        if (p.remPen <= 0.005 && p.remUsd <= 0.005) break;
      }
    });

    // 4. Registrar la cobertura mensual y acumular globales
    const cardPendingCycles: CardPendingCycle[] = [];

    const nowAmort = new Date();
    const todayStrAmort = `${nowAmort.getFullYear()}-${(nowAmort.getMonth() + 1).toString().padStart(2, '0')}-${nowAmort.getDate().toString().padStart(2, '0')}`;

    sortedBuckets.forEach(b => {
      const unpaidPen = round2(Math.max(0, b.billedPen - b.coveredPen));
      const unpaidUsd = round2(Math.max(0, b.billedUsd - b.coveredUsd));
      const isCovered = unpaidPen <= 0.009 && unpaidUsd <= 0.009;

      const cov: CardMonthCoverage = {
        cardId: card.id,
        monthKey: b.monthKey,
        representativeDueDate: b.dueDate,
        billedDuePen: round2(b.billedPen),
        billedDueUsd: round2(b.billedUsd),
        coveredPen: round2(b.coveredPen),
        coveredUsd: round2(b.coveredUsd),
        unpaidPen,
        unpaidUsd,
        paidInAdvancePen: round2(b.paidInAdvancePen),
        paidInMonthPen: round2(b.paidInMonthPen),
        isCovered
      };

      byCardAndMonth.set(`${card.id}_${b.monthKey}`, cov);

      const cycleUsdRate = b.billedUsd > 0.005 ? (b.billedUsdInPen / b.billedUsd) : 1;
      const unpaidUsdInPen = unpaidUsd > 0.005 ? round2(unpaidUsd * cycleUsdRate) : 0;
      const unpaidTotalPen = round2(unpaidPen + unpaidUsdInPen);

      // Acumuladores por mes calendario de vencimiento
      billedPenByMonth.set(b.monthKey, round2((billedPenByMonth.get(b.monthKey) || 0) + b.billedPen));
      billedUsdByMonth.set(b.monthKey, round2((billedUsdByMonth.get(b.monthKey) || 0) + b.billedUsd));
      unpaidPenByMonth.set(b.monthKey, round2((unpaidPenByMonth.get(b.monthKey) || 0) + unpaidPen));
      unpaidUsdByMonth.set(b.monthKey, round2((unpaidUsdByMonth.get(b.monthKey) || 0) + unpaidUsd));
      unpaidUsdInPenByMonth.set(b.monthKey, round2((unpaidUsdInPenByMonth.get(b.monthKey) || 0) + unpaidUsdInPen));
      unpaidTotalPenByMonth.set(b.monthKey, round2((unpaidTotalPenByMonth.get(b.monthKey) || 0) + unpaidTotalPen));
      paidInAdvanceByMonth.set(b.monthKey, round2((paidInAdvanceByMonth.get(b.monthKey) || 0) + b.paidInAdvancePen));

      const cycleDates = getCardCycleBillingDates(b.monthKey, card);
      const closeDate = b.closeDate || cycleDates.closeDate;
      const startDate = b.startDate || cycleDates.startDate;
      const dueDate = b.dueDate || cycleDates.dueDate;

      const isClosed = todayStrAmort >= closeDate;
      const isOverdue = todayStrAmort > dueDate && (unpaidPen > 0.009 || unpaidUsd > 0.009);

      if (isClosed && unpaidTotalPen > 0.005) {
        unpaidBilledTotalPenByMonth.set(b.monthKey, round2((unpaidBilledTotalPenByMonth.get(b.monthKey) || 0) + unpaidTotalPen));
      }

      const [cYear, cMonth, cDay] = closeDate.split('-');
      const [sYear, sMonth, sDay] = startDate.split('-');
      const [dYear, dMonth, dDay] = dueDate.split('-');

      const cycleName = isClosed 
        ? `Estado de cuenta al ${cDay}/${cMonth}` 
        : `Consumos en curso (Corte ${cDay}/${cMonth})`;
      const periodLabel = `${sDay}/${sMonth} al ${cDay}/${cMonth}`;

      let label = '';
      if (isOverdue) {
        label = `⚠️ [Vencido] ${cycleName} (${periodLabel}) • Venció el ${dDay}/${dMonth}`;
      } else if (isClosed) {
        label = `[Facturado] ${cycleName} (${periodLabel}) • Vence el ${dDay}/${dMonth}`;
      } else {
        label = `[En curso] ${cycleName} (${periodLabel}) • Vence el ${dDay}/${dMonth}`;
      }

      if (!isCovered) {
        cardPendingCycles.push({
          monthKey: b.monthKey,
          dueDate,
          closeDate,
          startDate,
          unpaidPen,
          unpaidUsd,
          unpaidUsdInPen,
          billedPen: round2(b.billedPen),
          billedUsd: round2(b.billedUsd),
          coveredPen: round2(b.coveredPen),
          coveredUsd: round2(b.coveredUsd),
          isClosed,
          isOverdue,
          cycleName,
          periodLabel,
          label,
          txCount: b.txCount || 0
        });
      }
    });

    pendingCyclesByCard.set(card.id, cardPendingCycles);
  });

  return {
    byCardAndMonth,
    unpaidPenByMonth,
    unpaidUsdByMonth,
    unpaidTotalPenByMonth,
    unpaidUsdInPenByMonth,
    unpaidBilledTotalPenByMonth,
    billedPenByMonth,
    billedUsdByMonth,
    paidInAdvanceByMonth,
    pendingCyclesByCard
  };
}

/**
 * Cadena de saldos de débito mes a mes (running balance).
 *
 * El saldo inicial de cada mes se ARRASTRA automáticamente del cierre proyectado
 * del mes anterior, salvo que exista un override explícito para ese mes (la clave
 * está presente en `overrides`), que ancla el saldo y corta el arrastre aguas
 * arriba. Cada eslabón reutiliza `calculateCurrentDebitBalance` con inputs ya
 * acotados al mes, de modo que las cobranzas, abonos y payables se cuentan una
 * sola vez a lo largo de toda la cadena.
 *
 * Devuelve, por cada mes del rango con actividad, `{ initial, closing }`.
 */
export function computeMonthlyDebitChain(params: {
  overrides: Record<string, number>;
  transactions: Transaction[];
  extraIncomes: Record<string, OtherIncome[]>;
  cardPayments: {
    paymentMethodId: string;
    amountPaid: number;
    paymentDate: string;
    sourceType?: string;
    currency?: string;
    originalAmount?: number;
    exchangeRate?: number;
    amountPen?: number;
    itfAmount?: number;
    targetMonth?: string;
  }[];
  receivables: Receivable[];
  payables: Payable[];
  paymentMethods: PaymentMethod[];
  monthlySalaries: Record<string, number>;
  currentSalaryTotal: number;
  primaryPayDay?: number;
  extraKeys?: string[];
}): Record<string, { initial: number; closing: number }> {
  const {
    overrides,
    transactions,
    extraIncomes,
    cardPayments,
    receivables,
    payables,
    paymentMethods,
    monthlySalaries,
    currentSalaryTotal,
    primaryPayDay = 30,
    extraKeys = []
  } = params;

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const isMonthKey = (k: string) => /^\d{4}-\d{2}$/.test(k);
  const pushTo = <T,>(m: Map<string, T[]>, k: string, v: T) => {
    const arr = m.get(k);
    if (arr) arr.push(v); else m.set(k, [v]);
  };

  const debitMethodIds = paymentMethods.filter(p => p.type === 'debit' || p.type === 'cash').map(p => p.id);
  const creditCardIds = paymentMethods.filter(p => p.type === 'credit').map(p => p.id);

  // "Hoy" real (mes en curso): los meses anteriores se reconcilian con movimientos
  // reales; los meses en curso/futuros restan compromisos (deudas y cuotas por vencer).
  const nowRef = new Date();
  const realTodayKey = `${nowRef.getFullYear()}-${(nowRef.getMonth() + 1).toString().padStart(2, '0')}`;

  // Índices por mes: evita recorrer todo el historial en cada eslabón de la cadena.
  const txByMonth = new Map<string, Transaction[]>();
  transactions.forEach(t => {
    const k = (t.date || '').slice(0, 7);
    if (isMonthKey(k)) pushTo(txByMonth, k, t);
  });

  // Amortización inteligente y cobertura real de cuotas/estados de cuenta de tarjeta
  // Resuelve timing mismatches (ej. pago el 30/09 para estado de cuenta que vence el 15/10)
  // evitando que el compromiso se reste dos veces del débito en meses futuros.
  const cardAmortization = computeCardBillingAmortization({
    transactions,
    cardPayments: cardPayments as CardPayment[],
    paymentMethods
  });

  // Salidas reales en cuenta bancaria (soles) y amortizaciones por divisa
  const cardByMonth = new Map<string, number>();
  const cardPaidPenByMonth = new Map<string, number>();
  const cardPaidUsdByMonth = new Map<string, number>();

  cardPayments.forEach(p => {
    const isRefund = p.sourceType === 'MERCHANT_REFUND' || p.sourceType === 'BANK_CREDIT';
    const isUsdSavings = p.sourceType === 'USD_SAVINGS_ACCOUNT';
    const isUsd = p.currency === 'USD';
    const nominalAmt = p.originalAmount !== undefined ? p.originalAmount : p.amountPaid;
    const penDeduction = p.amountPen !== undefined 
      ? p.amountPen 
      : (isUsd && p.exchangeRate ? Math.round(nominalAmt * p.exchangeRate * 100) / 100 : p.amountPaid);

    const k = (p.paymentDate || '').slice(0, 7);
    if (!isMonthKey(k)) return;

    // Solo descuenta de saldo débito si no es reembolso ni ahorros directos en USD.
    // Incluye el ITF bancario retenido (salida real de liquidez en cuenta).
    if (!isRefund && !isUsdSavings) {
      const itf = p.itfAmount || 0;
      cardByMonth.set(k, (cardByMonth.get(k) || 0) + penDeduction + itf);
    }

    // Cobertura de cuotas bancarias por divisa
    if (isUsd) {
      cardPaidUsdByMonth.set(k, (cardPaidUsdByMonth.get(k) || 0) + nominalAmt);
    } else {
      cardPaidPenByMonth.set(k, (cardPaidPenByMonth.get(k) || 0) + penDeduction);
    }
  });

  // Cuotas/estados de cuenta de tarjeta por VENCIMIENTO bancario, por mes (neto de
  // reembolsos) separado por PEN y USD para evitar discrepancias por T.C.
  const cardBillDuePenByMonth = new Map<string, number>();
  const cardBillDueUsdByMonth = new Map<string, number>();
  const cardBillRateByMonth = new Map<string, number>();

  transactions.forEach(t => {
    if (!creditCardIds.includes(t.paymentMethodId)) return;
    const k = (t.paymentDueDate || '').slice(0, 7);
    if (!isMonthKey(k)) return;

    if (t.currency === 'USD') {
      const netUsd = t.isRefund ? -Math.abs(t.originalAmount) : t.originalAmount;
      cardBillDueUsdByMonth.set(k, (cardBillDueUsdByMonth.get(k) || 0) + netUsd);
      if (t.exchangeRate && t.exchangeRate > 0) {
        cardBillRateByMonth.set(k, t.exchangeRate);
      }
    } else {
      const netPen = t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
      cardBillDuePenByMonth.set(k, (cardBillDuePenByMonth.get(k) || 0) + netPen);
    }
  });

  // Deudas propias con vencimiento programado, por mes (saldo pendiente en PEN).
  const scheduledDueByMonth = new Map<string, number>();
  payables.forEach(p => {
    if (p.status === 'PAID') return;
    const k = (p.dueDate || '').slice(0, 7);
    if (!isMonthKey(k)) return;
    const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
    const pen = p.currency === 'USD' ? rem * (p.exchangeRate || FALLBACK_USD_PEN_RATE) : rem;
    // Si la deuda venció antes del mes en curso y sigue impaga, es un compromiso exigible hoy
    const targetKey = k < realTodayKey ? realTodayKey : k;
    scheduledDueByMonth.set(targetKey, (scheduledDueByMonth.get(targetKey) || 0) + Math.max(0, pen));
  });

  // Préstamos indexados por cada mes en que recibieron un abono (fecha real de
  // cobro). calculateCurrentDebitBalance suma solo los abonos del mes evaluado.
  const recByMonth = new Map<string, Receivable[]>();
  receivables.forEach(r => {
    const months = new Set(getReceivableCollectionEntries(r).map(e => e.date.slice(0, 7)));
    months.forEach(k => { if (isMonthKey(k)) pushTo(recByMonth, k, r); });
  });

  // Universo de meses relevantes: overrides, gastos (por fecha y por vencimiento),
  // ingresos extra, abonos a tarjeta, cobranzas y los meses extra solicitados
  // (mes visible / mes en curso) para que el rango cubra la vista actual.
  const keys = new Set<string>();
  Object.keys(overrides).forEach(k => { if (isMonthKey(k)) keys.add(k); });
  txByMonth.forEach((_, k) => keys.add(k));
  transactions.forEach(t => { const k = (t.paymentDueDate || '').slice(0, 7); if (isMonthKey(k)) keys.add(k); });
  Object.keys(extraIncomes).forEach(k => { if (isMonthKey(k)) keys.add(k); });
  cardByMonth.forEach((_, k) => keys.add(k));
  scheduledDueByMonth.forEach((_, k) => keys.add(k));
  recByMonth.forEach((_, k) => keys.add(k));
  extraKeys.forEach(k => { if (isMonthKey(k)) keys.add(k); });

  if (keys.size === 0) return {};

  const sorted = Array.from(keys).sort();
  let [y, m] = sorted[0].split('-').map(Number);
  const [ey, em] = sorted[sorted.length - 1].split('-').map(Number);

  const out: Record<string, { initial: number; closing: number }> = {};
  let carry = 0;
  let guard = 0;
  while ((y < ey || (y === ey && m <= em)) && guard < 600) {
    guard++;
    const key = `${y}-${m.toString().padStart(2, '0')}`;
    const hasOverride = Object.prototype.hasOwnProperty.call(overrides, key);
    const initial = hasOverride ? overrides[key] : carry;

    // Un sueldo definido en 0 para el mes se respeta; solo un mes sin sueldo configurado usa el actual
    const salaryAmt = Object.prototype.hasOwnProperty.call(monthlySalaries, key) ? monthlySalaries[key] : currentSalaryTotal;
    const effectivePayDay = getEffectiveDayOfMonth(y, m, primaryPayDay);
    const salariesArr = [{ id: 'chain-salary', source: 'salary', amount: salaryAmt, payDay: effectivePayDay }];
    const endOfMonthDate = getEndOfMonthDate(y, m);

    const res = calculateCurrentDebitBalance(
      initial,
      salariesArr,
      extraIncomes[key] || [],
      recByMonth.get(key) || [],
      txByMonth.get(key) || [],
      debitMethodIds,
      cardByMonth.get(key) || 0,
      endOfMonthDate,
      payables
    );

    // Compromisos que reducen la caja proyectada del mes: deudas propias por vencer +
    // cuotas de tarjeta por vencer no cubiertas por los abonos.
    // Usamos cardAmortization para tomar el saldo NETO impago real de ese ciclo,
    // garantizando que si el ciclo ya fue pagado con anticipación en el mes anterior,
    // el compromiso sea S/ 0 y NO se descuente doblemente.
    const pendingPenCard = cardAmortization.unpaidPenByMonth.get(key) || 0;
    const pendingUsdCard = cardAmortization.unpaidUsdByMonth.get(key) || 0;
    const usdRate = cardBillRateByMonth.get(key) || FALLBACK_USD_PEN_RATE;
    const pendingCardTotal = cardAmortization.unpaidTotalPenByMonth?.get(key) ?? round2(pendingPenCard + (pendingUsdCard * usdRate));

    const commitments = key >= realTodayKey
      ? (scheduledDueByMonth.get(key) || 0) + pendingCardTotal
      : 0;

    const closing = round2(res.projectedDebitBalanceMonthEnd - commitments);
    out[key] = { initial: round2(initial), closing };
    carry = closing;

    m++;
    if (m > 12) { m = 1; y++; }
  }

  return out;
}

/**
 * Diagnóstico de Liquidez Mensual ("¿Puedo cubrir este mes?")
 *
 * Mide la capacidad de pago del mes unificando todos los flujos de caja reales y
 * compromisos bancarios:
 * - Entradas: saldo inicial + sueldos + otros ingresos + cobranzas + préstamos recibidos a débito.
 * - Salidas ejecutadas: gastos en débito/efectivo + abonos a tarjeta + pagos a acreedores efectuados este mes.
 * - Compromisos por vencer: cuotas de tarjeta pendientes del mes + deudas propias programadas por vencer.
 *
 * Conserva la invariancia contable: pagar una deuda anticipadamente dentro del mismo mes
 * transfiere el saldo de "compromiso pendiente" a "salida pagada", manteniendo el
 * Margen de fin de mes exactamente inalterado.
 */
export function calculateMonthlyDiagnostic(
  budget: MonthlyBudget,
  transactions: Transaction[],
  receivables: Receivable[],
  allTransactions: Transaction[],
  payables: Payable[] = [],
  cardPayments: CardPayment[] = [],
  paymentMethods: PaymentMethod[] = [],
  isPastMonth: boolean = false,
  cardAmortization?: CardAmortizationSchedule
): LiquidityDiagnostic {
  const targetYearMonth = `${budget.year}-${budget.month.toString().padStart(2, '0')}`;

  // 1. Total Ingresos = Sueldo + Otros Ingresos (excluyendo préstamos de deuda legados)
  const otherIncomesTotal = budget.otherIncomes
    .filter(curr => !curr.id || !curr.id.startsWith('inc-loan-'))
    .reduce((acc, curr) => acc + curr.amount, 0);
  const totalIncome = budget.baseSalary + otherIncomesTotal;

  // 2. Gastos consumidos en este mes calendario (descontando reembolsos y devoluciones)
  const totalExpensesConsumed = transactions.reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

  // 3. Saldo simple restante (Ingresos - Gastos). Tasa de ahorro = ingresos vs gasto
  // devengado (no toca deudas/cobranzas: mide cuánto del ingreso te quedas).
  const simpleRemaining = totalIncome - totalExpensesConsumed;
  const savingsRatePercentage = totalIncome > 0 ? (simpleRemaining / totalIncome) * 100 : 0;

  // 4. Cobranzas a terceros con fecha de abono en este mes (con paridad cambiaria en USD)
  const collectedReceivables = receivables.reduce((acc, curr) => {
    return acc + getReceivableCollectionEntries(curr)
      .filter(entry => entry.date.startsWith(targetYearMonth))
      .reduce((sum, entry) => sum + entry.amountPen, 0);
  }, 0);

  // 4.b Préstamos recibidos acreditados a débito ESTE mes: entran como caja real
  // disponible (mismo criterio que el saldo de débito).
  const borrowedToDebit = payables
    .filter(p => p.isCreditedToDebit && (p.issueDate || '').startsWith(targetYearMonth))
    .reduce((acc, p) => {
      const isUsd = p.currency === 'USD';
      const orig = (isUsd && p.originalAmount) ? p.originalAmount : (p.originalAmount ?? p.totalAmount ?? 0);
      const pen = isUsd ? (p.amountPen || orig * (p.exchangeRate || FALLBACK_USD_PEN_RATE)) : orig;
      return acc + Math.max(0, pen);
    }, 0);

  // 5. Total disponible en cuenta (incluye préstamos acreditados a débito)
  const totalAvailable = budget.initialDebitBalance + totalIncome + collectedReceivables + borrowedToDebit;

  // 6.a Amortizaciones pagadas a acreedores en este mes (salida de caja real ejecutada):
  let paidPayablesThisMonth = 0;
  payables.forEach(p => {
    const isUsd = p.currency === 'USD';
    const exRate = p.exchangeRate || FALLBACK_USD_PEN_RATE;
    (p.payments || []).forEach(pay => {
      if ((pay.paymentDate || '').startsWith(targetYearMonth)) {
        const amt = pay.amountPaid || pay.amount || 0;
        paidPayablesThisMonth += isUsd ? amt * exRate : amt;
      }
    });
  });

  // 6.b Deudas propias pendientes con vencimiento este mes (o vencidas impagas de meses previos si no es mes cerrado):
  const scheduledPayablesDue = payables
    .filter(p => {
      if (p.status === 'PAID') return false;
      const due = (p.dueDate || '');
      if (due.startsWith(targetYearMonth)) return true;
      if (!isPastMonth && due.length >= 7 && due < targetYearMonth) return true;
      return false;
    })
    .reduce((acc, p) => {
      const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
      const pen = p.currency === 'USD' ? rem * (p.exchangeRate || FALLBACK_USD_PEN_RATE) : rem;
      return acc + Math.max(0, pen);
    }, 0);

  // 6.c Salidas de tarjeta de crédito y gastos débito:
  const creditCardIds = paymentMethods.filter(p => p.type === 'credit').map(p => p.id);
  let debitExpensesThisMonth = 0;
  let cardOutflowThisMonth = 0;

  if (paymentMethods.length > 0) {
    // Gastos pagados con débito o efectivo en el mes
    debitExpensesThisMonth = transactions
      .filter(t => !creditCardIds.includes(t.paymentMethodId))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    // Abonos pagados a tarjeta en el mes (excluyendo reembolsos de banco o comercio o cuenta propia en USD).
    // Suma la amortización nominal y el ITF bancario retenido para reflejar el egreso exacto de fondos.
    const cardPaymentsTotal = cardPayments
      .filter(p => p.paymentDate.startsWith(targetYearMonth) && p.sourceType !== 'MERCHANT_REFUND' && p.sourceType !== 'BANK_CREDIT' && p.sourceType !== 'USD_SAVINGS_ACCOUNT')
      .reduce((acc, curr) => {
        const nominalAmt = curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid;
        const penAmt = curr.amountPen !== undefined 
          ? curr.amountPen 
          : (curr.currency === 'USD' && curr.exchangeRate ? Math.round(nominalAmt * curr.exchangeRate * 100) / 100 : curr.amountPaid);
        const itf = curr.itfAmount || 0;
        return acc + penAmt + itf;
      }, 0);

    // Vencimientos de tarjeta este mes por moneda
    const cardBillsDuePen = allTransactions
      .filter(t => creditCardIds.includes(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYearMonth) && t.currency !== 'USD')
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const cardBillsDueUsd = allTransactions
      .filter(t => creditCardIds.includes(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYearMonth) && t.currency === 'USD')
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.originalAmount) : curr.originalAmount), 0);

    // Abonos del mes por moneda (para verificar cobertura de vencimientos bancarios)
    const cardPaidPenThisMonth = cardPayments
      .filter(p => p.paymentDate.startsWith(targetYearMonth) && p.currency !== 'USD')
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : curr.amountPaid), 0);

    const cardPaidUsdThisMonth = cardPayments
      .filter(p => p.paymentDate.startsWith(targetYearMonth) && p.currency === 'USD')
      .reduce((acc, curr) => acc + (curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid), 0);

    // Amortización inteligente y cobertura real de cuotas/estados de cuenta de tarjeta:
    // Vincula abonos previos o anticipados con los ciclos correspondientes para evitar doble penalización.
    const amort = cardAmortization || computeCardBillingAmortization({
      transactions: allTransactions,
      cardPayments: cardPayments as CardPayment[],
      paymentMethods
    });

    const pendingCardPenDue = isPastMonth
      ? 0
      : (amort ? (amort.unpaidPenByMonth.get(targetYearMonth) ?? Math.max(0, cardBillsDuePen - cardPaidPenThisMonth)) : Math.max(0, cardBillsDuePen - cardPaidPenThisMonth));

    const pendingCardUsdDue = isPastMonth
      ? 0
      : (amort ? (amort.unpaidUsdByMonth.get(targetYearMonth) ?? Math.max(0, cardBillsDueUsd - cardPaidUsdThisMonth)) : Math.max(0, cardBillsDueUsd - cardPaidUsdThisMonth));

    const usdTx = allTransactions.find(t => creditCardIds.includes(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYearMonth) && t.currency === 'USD' && t.exchangeRate && t.exchangeRate > 0);
    const usdPendingRate = usdTx?.exchangeRate || FALLBACK_USD_PEN_RATE;
    const pendingCardTotalDue = isPastMonth
      ? 0
      : (amort?.unpaidTotalPenByMonth?.get(targetYearMonth) ?? (pendingCardPenDue + (pendingCardUsdDue * usdPendingRate)));

    // En mes cerrado manda lo efectivamente abonado. En mes en curso/futuro es lo abonado más lo pendiente neto que falta pagar
    cardOutflowThisMonth = isPastMonth
      ? cardPaymentsTotal
      : (cardPaymentsTotal + pendingCardTotalDue);
  } else {
    // Fallback si no se pasan paymentMethods: usa cálculo por vencimiento de allTransactions
    cardOutflowThisMonth = allTransactions
      .filter(t => t.paymentDueDate.startsWith(targetYearMonth))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);
  }

  // Salida total de caja del mes (incluye pagos ya realizados a acreedores):
  const realCashOutflow = debitExpensesThisMonth + cardOutflowThisMonth + paidPayablesThisMonth;

  // 7. Margen de Liquidez = disponible - salidas del mes (débito + tarjetas + deudas pagadas) - deudas pendientes programadas
  const liquidityMargin = Math.round((totalAvailable - realCashOutflow - scheduledPayablesDue) * 100) / 100;
  const isPositive = liquidityMargin >= 0;

  const statusText = isPositive
    ? `Alcanza: sobra S/ ${liquidityMargin.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `NO ALCANZA: falta S/ ${Math.abs(liquidityMargin).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return {
    totalAvailable: Math.round(totalAvailable * 100) / 100,
    realCashOutflow: Math.round(realCashOutflow * 100) / 100,
    liquidityMargin,
    isPositive,
    statusText,
    savingsRatePercentage,
    totalExpensesConsumed,
    simpleRemaining
  };
}

/**
 * Score de Salud Financiera DETERMINISTA y explicable (0-100).
 *
 * Se calcula íntegramente en código (sin IA) para que sea reproducible: los mismos
 * datos siempre dan el mismo puntaje. La IA solo se usa después para redactar y
 * priorizar en lenguaje natural, nunca para inventar el número.
 *
 * Ponderación: liquidez 35 · tasa de ahorro 30 · carga de deuda TC 20 · tendencia 15.
 */
export type HealthLevel = 'Excelente' | 'Saludable' | 'Alerta' | 'Crítico';

export interface HealthScoreComponent {
  key: string;
  label: string;
  points: number;   // puntos obtenidos
  max: number;      // puntos posibles
  detail: string;   // explicación breve del porqué
}

export interface FinancialHealthResult {
  score: number;
  level: HealthLevel;
  components: HealthScoreComponent[];
  trend: { avgPriorSavings: number; currentSavings: number; improving: boolean };
}

export function computeFinancialHealthScore(params: {
  totalIncome: number;
  liquidityMargin: number;
  savingsRatePercentage: number;
  cardObligations: number;   // consumo + deuda inicial acumulados a la fecha
  cardPaid: number;          // pagado a la fecha
  historicalFlow: { key: string; savings: number; isProjected: boolean }[];
  currentMonthKey: string;
}): FinancialHealthResult {
  const {
    totalIncome,
    liquidityMargin,
    savingsRatePercentage,
    cardObligations,
    cardPaid,
    historicalFlow,
    currentMonthKey
  } = params;

  const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
  const income = totalIncome > 0 ? totalIncome : 1;
  const round1 = (n: number) => Math.round(n * 10) / 10;

  // 1. Liquidez (35): margen del mes relativo al ingreso. -20% → 0 pts, +20% → 35 pts.
  const marginRatio = liquidityMargin / income;
  const liquidityPts = clamp01((marginRatio + 0.2) / 0.4) * 35;

  // 2. Tasa de ahorro (30): meta 20%. 0% → 0 pts, ≥20% → 30 pts.
  const savingsPts = clamp01(savingsRatePercentage / 20) * 30;

  // 3. Carga de deuda TC (20): deuda neta pendiente relativa al ingreso mensual.
  const netDebt = Math.max(0, cardObligations - cardPaid);
  const debtBurden = netDebt / income;
  const debtPts = clamp01(1 - debtBurden) * 20;

  // 4. Tendencia (15): ahorro del mes vs promedio de meses cerrados anteriores.
  const priorClosed = historicalFlow.filter(m => !m.isProjected && m.key < currentMonthKey);
  const avgPriorSavings = priorClosed.length > 0
    ? priorClosed.reduce((acc, m) => acc + m.savings, 0) / priorClosed.length
    : 0;
  const currentSavings = historicalFlow.find(m => m.key === currentMonthKey)?.savings ?? 0;
  let trendPts: number;
  if (priorClosed.length === 0) {
    trendPts = 7.5; // sin histórico suficiente: neutral
  } else {
    const trendRatio = (currentSavings - avgPriorSavings) / income;
    trendPts = clamp01(0.5 + trendRatio * 2) * 15;
  }

  const rawScore = liquidityPts + savingsPts + debtPts + trendPts;
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const level: HealthLevel = score >= 80 ? 'Excelente' : score >= 60 ? 'Saludable' : score >= 40 ? 'Alerta' : 'Crítico';

  const components: HealthScoreComponent[] = [
    {
      key: 'liquidity',
      label: 'Liquidez del mes',
      points: round1(liquidityPts),
      max: 35,
      detail: liquidityMargin >= 0
        ? `Margen positivo de ${(marginRatio * 100).toFixed(0)}% sobre tus ingresos.`
        : `Déficit de ${Math.abs(marginRatio * 100).toFixed(0)}% frente a tus ingresos.`
    },
    {
      key: 'savings',
      label: 'Tasa de ahorro',
      points: round1(savingsPts),
      max: 30,
      detail: `Ahorras ${savingsRatePercentage.toFixed(1)}% del ingreso • meta 20%.`
    },
    {
      key: 'debt',
      label: 'Carga de deuda TC',
      points: round1(debtPts),
      max: 20,
      detail: netDebt > 0
        ? `Deuda neta pendiente equivale a ${(debtBurden * 100).toFixed(0)}% de un mes de ingreso.`
        : 'Sin deuda de tarjeta pendiente.'
    },
    {
      key: 'trend',
      label: 'Tendencia',
      points: round1(trendPts),
      max: 15,
      detail: priorClosed.length === 0
        ? 'Aún no hay meses cerrados previos para comparar.'
        : currentSavings >= avgPriorSavings
        ? 'Tu ahorro mejora respecto a meses anteriores.'
        : 'Tu ahorro cae respecto a meses anteriores.'
    }
  ];

  return {
    score,
    level,
    components,
    trend: {
      avgPriorSavings: round1(avgPriorSavings),
      currentSavings: round1(currentSavings),
      improving: currentSavings >= avgPriorSavings
    }
  };
}

// ==========================================
// COMPRAS EN CUOTAS CON INTERESES: CAPITAL E INTERÉS DE CADA CUOTA
// ==========================================

/** Capital e interés de una cuota, en la moneda del plan. */
export interface InstallmentSplit {
  capital: number;
  interest: number;
}

/** Desglose de un plan de cuotas: precio, total con intereses y capital/interés por cuota. */
export interface InstallmentPlanBreakdown {
  purchaseAmount: number;
  totalWithInterest: number;
  totalInterest: number;
  hasInterest: boolean;
  /** TEA usada para separar capital e interés (0.4 = 40%). null si el plan no tiene intereses o no se pudo calcular. */
  annualRate: number | null;
  /** Capital e interés por id de cuota. Vacío si no se pudo reconstruir el cronograma. */
  splits: Map<string, InstallmentSplit>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const daysBetween = (fromStr: string, toStr: string): number => {
  const [y1, m1, d1] = fromStr.split('-').map(Number);
  const [y2, m2, d2] = toStr.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
};

/**
 * Reconstruye el cronograma de una compra en cuotas como lo hace el banco:
 * cuota fija, interés diario con la TEA (año de 360 días) sobre el capital que
 * falta, desde la fecha de compra (contando ese día) hasta el primer vencimiento,
 * y luego de vencimiento a vencimiento. La TEA se deduce de la cuota registrada.
 *
 * Verificado con un estado de cuenta real: S/ 5,499.00 en 12 cuotas de S/ 551.07
 * (TEA 40%, compra 21/12, primer pago 25/01) da S/ 362.90 de capital y S/ 188.17
 * de interés en la cuota 1, igual que el banco.
 *
 * Si el plan tuvo un prepago o le faltan cuotas, no se separa el interés (splits vacío).
 */
export function computeInstallmentPlanBreakdown(
  planTxs: Transaction[],
  card?: PaymentMethod
): InstallmentPlanBreakdown | null {
  const txs = planTxs.filter(t => !t.isRefund);
  if (txs.length === 0) return null;
  const currency = txs[0].currency || 'PEN';
  const amt = (t: Transaction) => (currency === 'USD' ? (t.originalAmount || 0) : (t.amountPen || 0));

  const sorted = [...txs].sort((a, b) =>
    (a.currentInstallment || 0) - (b.currentInstallment || 0) ||
    (a.paymentDueDate || a.date).localeCompare(b.paymentDueDate || b.date)
  );

  let purchaseAmount = Number(sorted.find(t => t.originalTotalAmount && t.originalTotalAmount > 0)?.originalTotalAmount || 0);
  if (!(purchaseAmount > 0)) {
    const m = sorted.map(t => (t.notes || '').match(/\[origTotal:([\d.]+)\]/)).find(Boolean);
    purchaseAmount = m ? parseFloat(m[1]) : 0;
  }

  const n = Math.max(...sorted.map(t => t.totalInstallments || 0), 0);
  const totalWithInterest = round2(sorted.reduce((s, t) => s + amt(t), 0));
  const complete =
    n > 0 &&
    sorted.length === n &&
    sorted.every((t, i) => (t.currentInstallment || 0) === i + 1) &&
    !sorted.some(t => (t.notes || '').includes('[prepago:'));

  if (!(purchaseAmount > 0) || !complete) {
    return {
      purchaseAmount: purchaseAmount > 0 ? purchaseAmount : totalWithInterest,
      totalWithInterest,
      totalInterest: purchaseAmount > 0 ? Math.max(0, round2(totalWithInterest - purchaseAmount)) : 0,
      hasInterest: purchaseAmount > 0 && totalWithInterest > purchaseAmount + 0.01 * n,
      annualRate: null,
      splits: new Map()
    };
  }

  const totalInterest = Math.max(0, round2(totalWithInterest - purchaseAmount));
  const hasInterest = totalWithInterest > purchaseAmount + 0.01 * n;
  const splits = new Map<string, InstallmentSplit>();

  if (!hasInterest) {
    sorted.forEach(t => splits.set(t.id, { capital: amt(t), interest: 0 }));
    return { purchaseAmount, totalWithInterest, totalInterest, hasInterest, annualRate: 0, splits };
  }

  // Vencimientos nominales (el día de pago de la tarjeta, sin mover por feriados)
  const dueDates = sorted.map(t => {
    const due = t.paymentDueDate || t.date;
    if (!card?.paymentDueDay) return due;
    const [y, m] = due.split('-').map(Number);
    const day = Math.min(card.paymentDueDay, getDaysInMonth(y, m));
    return `${y}-${m.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
  });
  const periods = dueDates.map((d, i) => (i === 0 ? daysBetween(sorted[0].date, d) + 1 : daysBetween(dueDates[i - 1], d)));
  if (periods.some(p => p <= 0)) {
    return { purchaseAmount, totalWithInterest, totalInterest, hasInterest, annualRate: null, splits };
  }
  const amounts = sorted.map(amt);

  const finalBalance = (rate: number): number => {
    let bal = purchaseAmount;
    for (let k = 0; k < n; k++) {
      bal = bal * Math.pow(1 + rate, periods[k] / 360) - amounts[k];
    }
    return bal;
  };

  let lo = 0;
  let hi = 10;
  if (finalBalance(hi) < 0) {
    return { purchaseAmount, totalWithInterest, totalInterest, hasInterest, annualRate: null, splits };
  }
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (finalBalance(mid) > 0) hi = mid;
    else lo = mid;
  }
  let rate = (lo + hi) / 2;
  // Los bancos publican la TEA con dos decimales (40.00%): si la tasa deducida
  // está a menos de 0.005 puntos de una así, se usa esa.
  const snapped = Math.round(rate * 10000) / 10000;
  if (Math.abs(snapped - rate) < 0.00005) rate = snapped;

  let bal = purchaseAmount;
  for (let k = 0; k < n; k++) {
    const t = sorted[k];
    if (k === n - 1) {
      const capital = round2(bal);
      splits.set(t.id, { capital, interest: round2(amounts[k] - capital) });
      break;
    }
    const interest = round2(bal * (Math.pow(1 + rate, periods[k] / 360) - 1));
    const capital = round2(amounts[k] - interest);
    if (capital <= 0) {
      return { purchaseAmount, totalWithInterest, totalInterest, hasInterest, annualRate: null, splits: new Map() };
    }
    splits.set(t.id, { capital, interest });
    bal = round2(bal - capital);
  }

  return { purchaseAmount, totalWithInterest, totalInterest, hasInterest, annualRate: rate, splits };
}

/** true si la cuota ya salió en un estado de cuenta (su corte ya pasó). */
export function isInstallmentBilled(t: Transaction, card: PaymentMethod | undefined, todayStr: string): boolean {
  const due = t.paymentDueDate || (card ? calculatePaymentDueDate(t.date, card) : t.date);
  if (!card || card.type !== 'credit') return due <= todayStr;
  const { closeDate } = getCardCycleBillingDates(due.slice(0, 7), card);
  return closeDate <= todayStr;
}

/**
 * Lo que el banco cuenta como deuda por cada cuota aún no facturada de una compra
 * con intereses: solo su capital. El interés de una cuota se cobra recién cuando
 * sale en el estado de cuenta, así que no es deuda antes de eso.
 * Devuelve, por id de cuota, el monto en la moneda del plan y su equivalente en soles.
 */
export function getUnbilledInstallmentDebt(
  transactions: Transaction[],
  card: PaymentMethod | undefined,
  todayStr: string
): Map<string, { original: number; pen: number }> {
  const result = new Map<string, { original: number; pen: number }>();
  const installmentTxs = transactions.filter(t => isInstallmentTx(t) && !t.isRefund);
  const groups = new Map<string, Transaction[]>();
  for (const t of installmentTxs) {
    const pid = getInstallmentPlanId(t, installmentTxs);
    const list = groups.get(pid) || [];
    list.push(t);
    groups.set(pid, list);
  }
  groups.forEach(planTxs => {
    const breakdown = computeInstallmentPlanBreakdown(planTxs, card);
    if (!breakdown || !breakdown.hasInterest || breakdown.splits.size === 0) return;
    for (const t of planTxs) {
      const split = breakdown.splits.get(t.id);
      if (!split || isInstallmentBilled(t, card, todayStr)) continue;
      const pen = t.currency === 'USD' ? round2(split.capital * (t.exchangeRate || FALLBACK_USD_PEN_RATE)) : split.capital;
      result.set(t.id, { original: split.capital, pen });
    }
  });
  return result;
}

/**
 * Resumen de Deuda y Estado por Tarjeta de Crédito
 */
export function calculateCardsDebtSummary(
  cards: PaymentMethod[],
  currentMonthTransactions: Transaction[],
  allTransactions: Transaction[],
  cardPayments: {
    paymentMethodId: string;
    amountPaid: number;
    paymentDate: string;
    sourceType?: string;
    currency?: string;
    originalAmount?: number;
    exchangeRate?: number;
    amountPen?: number;
    itfAmount?: number;
  }[],
  currentYear: number,
  currentMonth: number
): CardDebtSummary[] {
  const creditCards = cards.filter(c => c.type === 'credit');

  const cardAmortization = computeCardBillingAmortization({
    transactions: allTransactions,
    cardPayments: cardPayments as CardPayment[],
    paymentMethods: cards
  });

  return creditCards.map(card => {
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`;
    const targetYM = `${currentYear}-${currentMonth.toString().padStart(2, '0')}`;

    // Match by direct id, or by same-name alias against the real methods list
    const matchesCard = (methodId?: string) => {
      if (!methodId) return false;
      if (methodId === card.id) return true;
      const aliased = cards.find(p => p.id === methodId);
      return !!aliased && aliased.name.toLowerCase() === card.name.toLowerCase();
    };

    // Detección de cuotas de compras en cuotas
    const isInstallmentTxLocal = (t: Transaction) =>
      !!t.isInstallment ||
      (typeof t.notes === 'string' && t.notes.includes('[isInstallment:true]')) ||
      /\(Cuota\s+\d+[\s/de]+\d+\)/i.test(t.description || '');

    // Una cuota de compra en cuotas está pendiente/viva si su fecha de vencimiento bancario es >= hoy
    // o si habiendo vencido en un ciclo pasado, dicho ciclo aún no ha sido amortizado/cubierto por abonos.
    const isTxPendingInstallment = (t: Transaction): boolean => {
      if (!isInstallmentTxLocal(t) || t.isRefund) return false;
      const dd = t.paymentDueDate || (card ? calculatePaymentDueDate(t.date, card) : t.date);
      if (dd >= todayStr) return true;
      const dueMonth = dd.slice(0, 7);
      const cov = cardAmortization.byCardAndMonth.get(`${card.id}_${dueMonth}`);
      return !cov?.isCovered;
    };

    // 1. DESGLOSE DE CONSUMOS POR MONEDA (Soles y Dólares)
    // Consumos corrientes / rotativos (excluyendo cuotas pendientes diferidas para no duplicar compromisos de línea)
    const consumedPenThisMonth = currentMonthTransactions
      .filter(t => matchesCard(t.paymentMethodId) && t.currency !== 'USD' && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const consumedPenToDate = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && t.date <= todayStr && t.currency !== 'USD' && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const consumedThisMonthUsd = currentMonthTransactions
      .filter(t => matchesCard(t.paymentMethodId) && t.currency === 'USD' && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.originalAmount) : curr.originalAmount), 0);

    const consumedToDateUsd = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && t.date <= todayStr && t.currency === 'USD' && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.originalAmount) : curr.originalAmount), 0);

    // 1.b CUOTAS PENDIENTES DE COMPRAS EN CUOTAS ACTIVAS (Compromiso de línea bancaria)
    // Como lo muestra el banco: las cuotas ya facturadas cuentan completas (capital + interés)
    // y las que aún no se facturan cuentan solo por su capital. El interés de una cuota futura
    // no es deuda hasta que sale en el estado de cuenta, y si prepagas no lo pagas.
    const unbilledInstallmentDebt = getUnbilledInstallmentDebt(
      allTransactions.filter(t => matchesCard(t.paymentMethodId)),
      card,
      todayStr
    );
    const installmentDebtPen = (t: Transaction) => unbilledInstallmentDebt.get(t.id)?.pen ?? t.amountPen;
    const installmentDebtOriginal = (t: Transaction) => unbilledInstallmentDebt.get(t.id)?.original ?? t.originalAmount;

    const futureInstallmentTxsPen = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && isTxPendingInstallment(t) && t.currency !== 'USD');
    const futureInstallmentsPen = futureInstallmentTxsPen
      .reduce((acc, curr) => acc + installmentDebtPen(curr), 0);

    const futureInstallmentTxsUsd = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && isTxPendingInstallment(t) && t.currency === 'USD');
    const futureInstallmentsUsd = futureInstallmentTxsUsd
      .reduce((acc, curr) => acc + installmentDebtOriginal(curr), 0);

    const activeInstallmentPlans = new Set<string>();
    allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && isTxPendingInstallment(t))
      .forEach(t => {
        const pid = getInstallmentPlanId(t, allTransactions);
        if (pid) activeInstallmentPlans.add(pid);
      });
    const totalInstallmentPlansCount = activeInstallmentPlans.size;

    // 2. DESGLOSE DE ABONOS POR MONEDA (Soles y Dólares)
    // Se excluyen las amortizaciones extraordinarias de cuotas porque ya redujeron directamente futureInstallmentsPen en transactions
    const isRegularPayment = (p: CardPayment | any) => !isInstallmentPrepayment(p);

    const paidPenThisMonth = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate.startsWith(targetYM) && p.currency !== 'USD' && isRegularPayment(p))
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : curr.amountPaid), 0);

    const paidPenToDate = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate <= todayStr && p.currency !== 'USD' && isRegularPayment(p))
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : curr.amountPaid), 0);

    const paidThisMonthUsd = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate.startsWith(targetYM) && p.currency === 'USD' && isRegularPayment(p))
      .reduce((acc, curr) => acc + (curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid), 0);

    const paidToDateUsd = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate <= todayStr && p.currency === 'USD' && isRegularPayment(p))
      .reduce((acc, curr) => acc + (curr.originalAmount !== undefined ? curr.originalAmount : curr.amountPaid), 0);

    // 3. ESTADO DE DEUDA EN DÓLARES (Bimonetario, incluyendo cuotas diferidas en USD)
    let totalAccumulatedDebtUsd = Math.max(0, consumedToDateUsd + futureInstallmentsUsd - paidToDateUsd);
    const usdSurplus = Math.max(0, paidToDateUsd - consumedToDateUsd - futureInstallmentsUsd);
    const hasUsdDebt = totalAccumulatedDebtUsd > 0.009 || consumedThisMonthUsd > 0.009 || futureInstallmentsUsd > 0.009;

    // Transacciones en USD ordenadas cronológicamente para amortización FIFO del contravalor en soles
    const usdTransactionsToDate = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && (t.date <= todayStr || isInstallmentTx(t)) && t.currency === 'USD')
      .sort((a, b) => a.date.localeCompare(b.date));

    // Cálculo del contravalor en soles del saldo pendiente en USD (Opción A: estabilidad histórica FIFO)
    let usdPendingInPen = 0;
    if (totalAccumulatedDebtUsd > 0.009) {
      let coveredUsd = paidToDateUsd;
      for (const t of usdTransactionsToDate) {
        const txUsd = t.isRefund ? -Math.abs(t.originalAmount || 0) : (installmentDebtOriginal(t) || 0);
        const txPen = t.isRefund ? -Math.abs(t.amountPen || 0) : (installmentDebtPen(t) || 0);
        if (coveredUsd >= txUsd) {
          // Ya cubierto por abonos previos
          coveredUsd -= txUsd;
        } else if (coveredUsd > 0) {
          // Parcialmente cubierto
          const unpaidTxUsd = txUsd - coveredUsd;
          const ratio = txUsd > 0 ? unpaidTxUsd / txUsd : 0;
          usdPendingInPen += ratio * txPen;
          coveredUsd = 0;
        } else {
          // Totalmente pendiente con su monto_soles histórico
          usdPendingInPen += txPen;
        }
      }
      usdPendingInPen = Math.round(usdPendingInPen * 100) / 100;
    }

    // 4. BALANCES TOTALES Y CONSOLIDADOS (incluyendo cuotas futuras diferidas)
    const initialDebt = card.initialDebt || 0;
    let netBalancePen = initialDebt + consumedPenToDate + futureInstallmentsPen - paidPenToDate;

    // Pagos en una moneda que exceden su deuda cubren la deuda en la otra moneda
    // (mismo criterio que el motor de amortización por ciclo).
    if (netBalancePen < -0.009 && totalAccumulatedDebtUsd > 0.009 && usdPendingInPen > 0.009) {
      const rateUsd = usdPendingInPen / totalAccumulatedDebtUsd;
      const coverPen = Math.min(-netBalancePen, usdPendingInPen);
      usdPendingInPen = Math.round((usdPendingInPen - coverPen) * 100) / 100;
      totalAccumulatedDebtUsd = Math.max(0, totalAccumulatedDebtUsd - coverPen / rateUsd);
      netBalancePen += coverPen;
    } else if (usdSurplus > 0.009 && netBalancePen > 0.009) {
      const lastUsdPay = [...cardPayments]
        .filter(p => matchesCard(p.paymentMethodId) && p.currency === 'USD' && p.exchangeRate && p.exchangeRate > 1)
        .sort((a, b) => b.paymentDate.localeCompare(a.paymentDate))[0];
      const rate = lastUsdPay?.exchangeRate || FALLBACK_USD_PEN_RATE;
      netBalancePen -= Math.min(netBalancePen, usdSurplus * rate);
    }
    const totalAccumulatedDebtPen = Math.max(0, netBalancePen);

    // Balance consolidado en Soles (congelado con tipo de cambio histórico de compra):
    const netBalance = netBalancePen + usdPendingInPen;
    const hasPositiveBalance = netBalance < -0.009 && totalAccumulatedDebtUsd <= 0.009;
    const creditBalanceAmount = hasPositiveBalance ? Math.abs(netBalance) : 0;
    const totalAccumulatedDebt = Math.max(0, netBalance);

    // Línea de crédito disponible y desglose de cuotas futuras diferidas
    const limit = card.creditLimit || 0;
    const availableCredit = limit > 0 ? Math.max(0, limit - (hasPositiveBalance ? 0 : totalAccumulatedDebt)) : 0;
    const futureUsdRate = allTransactions.find(t => matchesCard(t.paymentMethodId) && t.currency === 'USD' && t.exchangeRate && t.exchangeRate > 0)?.exchangeRate || FALLBACK_USD_PEN_RATE;
    const futureInstallmentsDebt = Math.round((futureInstallmentsPen + (futureInstallmentsUsd * futureUsdRate)) * 100) / 100;

    // Métricas totales agregadas en PEN (usando el amountPen histórico individual de cada consumo):
    const consumedThisMonthPen = consumedPenThisMonth;
    const consumedToDatePen = consumedPenToDate;
    const consumedThisMonth = currentMonthTransactions
      .filter(t => matchesCard(t.paymentMethodId) && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen || 0) : (curr.amountPen || 0)), 0);

    const consumedToDate = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && t.date <= todayStr && !isTxPendingInstallment(t))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen || 0) : (curr.amountPen || 0)), 0);

    const paidThisMonthPen = paidPenThisMonth;
    const paidToDatePen = paidPenToDate;
    const paidThisMonth = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate.startsWith(targetYM))
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : (curr.currency === 'USD' && curr.exchangeRate ? (curr.originalAmount || curr.amountPaid) * curr.exchangeRate : curr.amountPaid)), 0);

    const paidToDate = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && p.paymentDate <= todayStr)
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : (curr.currency === 'USD' && curr.exchangeRate ? (curr.originalAmount || curr.amountPaid) * curr.exchangeRate : curr.amountPaid)), 0);

    // Días hasta corte y pago (corte efectivo ajustado al día hábil anterior)
    const closeThisMonth = getEffectiveBillingCloseDate(currentYear, currentMonth, card.billingCloseDay || 1);
    let nextEffectiveCloseDateStr = closeThisMonth.effectiveDate;
    if (todayStr > closeThisMonth.effectiveDate) {
      let nextCloseYear = currentYear;
      let nextCloseMonth = currentMonth + 1;
      if (nextCloseMonth > 12) {
        nextCloseMonth = 1;
        nextCloseYear += 1;
      }
      nextEffectiveCloseDateStr = getEffectiveBillingCloseDate(nextCloseYear, nextCloseMonth, card.billingCloseDay || 1).effectiveDate;
    }
    const daysUntilClose = Math.max(0, daysUntilDate(nextEffectiveCloseDateStr, now));

    const daysInCurMonth = getDaysInMonth(currentYear, currentMonth);
    const effPayDay = Math.min(card.paymentDueDay || 1, daysInCurMonth);
    let nextPayYear = currentYear;
    let nextPayMonth = currentMonth;
    if (now.getDate() > effPayDay) {
      nextPayMonth += 1;
      if (nextPayMonth > 12) {
        nextPayMonth = 1;
        nextPayYear += 1;
      }
    }
    const daysInPayMonth = getDaysInMonth(nextPayYear, nextPayMonth);
    const finalPayDay = Math.min(card.paymentDueDay || 1, daysInPayMonth);
    const paymentDateStr = `${nextPayYear}-${nextPayMonth.toString().padStart(2, '0')}-${finalPayDay.toString().padStart(2, '0')}`;
    const daysUntilPayment = Math.max(0, daysUntilDate(paymentDateStr, now));

    const dueDateStr = calculatePaymentDueDate(todayStr, card);
    const creditDaysAdvantage = Math.max(0, daysUntilDate(dueDateStr, now));

    // ==========================================
    // CRONOGRAMA MENSUAL DE VENCIMIENTOS (targetYM)
    // ==========================================
    const duePenInSelectedMonth = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYM) && t.currency !== 'USD')
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const dueInSelectedMonthUsd = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYM) && t.currency === 'USD')
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.originalAmount) : curr.originalAmount), 0);

    // Suma de amountPen histórico para las transacciones que vencen en el mes seleccionado
    const dueInSelectedMonth = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYM))
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const cov = cardAmortization.byCardAndMonth.get(`${card.id}_${targetYM}`);
    const netDuePenInSelectedMonth = cov ? cov.unpaidPen : Math.max(0, duePenInSelectedMonth - paidPenThisMonth);
    const netDueInSelectedMonthUsd = cov ? cov.unpaidUsd : Math.max(0, dueInSelectedMonthUsd - paidThisMonthUsd);

    // Tipo de cambio histórico ponderado para el componente en USD del ciclo targetYM
    const usdCycleTxs = allTransactions.filter(t => matchesCard(t.paymentMethodId) && (t.paymentDueDate || '').startsWith(targetYM) && t.currency === 'USD');
    const usdCycleBilled = usdCycleTxs.reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.originalAmount) : curr.originalAmount), 0);
    const usdCyclePen = usdCycleTxs.reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);
    const cycleUsdRate = usdCycleBilled > 0.005
      ? (usdCyclePen / usdCycleBilled)
      : (allTransactions.find(t => matchesCard(t.paymentMethodId) && t.currency === 'USD' && t.exchangeRate && t.exchangeRate > 0)?.exchangeRate || FALLBACK_USD_PEN_RATE);

    const netDueUsdInPen = netDueInSelectedMonthUsd > 0.005 ? Math.round(netDueInSelectedMonthUsd * cycleUsdRate * 100) / 100 : 0;
    let netDueInSelectedMonth = netDuePenInSelectedMonth + netDueUsdInPen;
    if (hasPositiveBalance) {
      netDueInSelectedMonth = 0;
    }

    const paidInSelectedMonth = cov 
      ? Math.round((cov.coveredPen + (cov.coveredUsd * cycleUsdRate)) * 100) / 100
      : Math.round((paidPenThisMonth + (paidThisMonthUsd * cycleUsdRate)) * 100) / 100;

    // El mes se considera pagado si tanto el componente en soles como en dólares están cubiertos
    const isPenCovered = duePenInSelectedMonth <= 0.009 || netDuePenInSelectedMonth <= 0.009;
    const isUsdCovered = dueInSelectedMonthUsd <= 0.009 || netDueInSelectedMonthUsd <= 0.009;
    const hasAnyDue = duePenInSelectedMonth > 0.009 || dueInSelectedMonthUsd > 0.009;
    const isPaidThisMonth = hasAnyDue && isPenCovered && isUsdCovered;

    // Saldo vencido arrastrado de meses previos sin pagar
    const dueBeforeSelectedMonth = allTransactions
      .filter(t => matchesCard(t.paymentMethodId) && (t.paymentDueDate || '') < `${targetYM}-01`)
      .reduce((acc, curr) => acc + (curr.isRefund ? -Math.abs(curr.amountPen) : curr.amountPen), 0);

    const paidBeforeSelectedMonth = cardPayments
      .filter(p => matchesCard(p.paymentMethodId) && (p.paymentDate || '') < `${targetYM}-01`)
      .reduce((acc, curr) => acc + (curr.amountPen !== undefined ? curr.amountPen : curr.amountPaid), 0);

    const overdueFromPastMonths = Math.max(0, dueBeforeSelectedMonth - paidBeforeSelectedMonth);

    return {
      paymentMethodId: card.id,
      cardName: card.name,
      cardColor: card.color,
      consumedThisMonth,
      consumedThisMonthPen,
      consumedToDate,
      consumedToDatePen,
      paidThisMonth,
      paidThisMonthPen,
      paidToDate,
      paidToDatePen,
      initialDebt,
      totalAccumulatedDebt,
      totalAccumulatedDebtPen,
      hasPositiveBalance,
      creditBalanceAmount,
      netBalance,
      netBalancePen,
      billingCloseDay: card.billingCloseDay || 0,
      paymentDueDay: card.paymentDueDay || 0,
      daysUntilClose,
      daysUntilPayment,
      creditDaysAdvantage,
      dueInSelectedMonth,
      dueInSelectedMonthPen: duePenInSelectedMonth,
      paidInSelectedMonth,
      paidInSelectedMonthPen: cov ? cov.coveredPen : paidPenThisMonth,
      netDueInSelectedMonth,
      netDueInSelectedMonthPen: netDuePenInSelectedMonth,
      isPaidThisMonth,
      overdueFromPastMonths,
      // Desglose bimoneda para UI y validación financiera
      hasUsdDebt,
      consumedThisMonthUsd,
      consumedToDateUsd,
      dueInSelectedMonthUsd,
      paidThisMonthUsd,
      paidToDateUsd,
      totalAccumulatedDebtUsd,
      netDueInSelectedMonthUsd,
      paidInAdvanceForSelectedMonth: cov ? cov.paidInAdvancePen : 0,
      // Cuotas futuras y disponibilidad bancaria real
      futureInstallmentsDebt,
      futureInstallmentsDebtPen: futureInstallmentsPen,
      futureInstallmentsDebtUsd: futureInstallmentsUsd,
      availableCredit,
      totalInstallmentPlansCount
    };
  });
}

/**
 * Generador inteligente de Compras en Cuotas (con o sin intereses)
 * Proyecta N cuotas mensuales distribuidas en el tiempo con sus paymentDueDate bancarios
 */
export function generateInstallmentTransactions(
  baseTx: {
    description: string;
    categoryId: string;
    paymentMethodId: string;
    currency: 'PEN' | 'USD';
    date: string; // YYYY-MM-DD
    notes?: string;
    isFixedSubscription?: boolean;
  },
  totalInstallments: number,
  totalAmount: number,
  exchangeRate: number,
  method?: PaymentMethod,
  monthlyInstallmentOverride?: number
): Transaction[] {
  const planId = `plan-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const monthlyAmount = monthlyInstallmentOverride && monthlyInstallmentOverride > 0
    ? monthlyInstallmentOverride
    : Number((totalAmount / totalInstallments).toFixed(2));

  const results: Transaction[] = [];
  const [baseYStr, baseMStr, baseDStr] = baseTx.date.split('-');
  let currentYear = parseInt(baseYStr, 10);
  let currentMonth = parseInt(baseMStr, 10); // 1-12
  const day = parseInt(baseDStr, 10);

  // Sin cuota con interés, la última absorbe los céntimos del redondeo para que la
  // suma de las cuotas sea exactamente el total (p. ej. 1000 en 3: 333.33 + 333.33 + 333.34).
  const hasOverride = !!(monthlyInstallmentOverride && monthlyInstallmentOverride > 0);
  const lastAmount = hasOverride
    ? monthlyAmount
    : Math.round((totalAmount - monthlyAmount * (totalInstallments - 1)) * 100) / 100;

  for (let i = 1; i <= totalInstallments; i++) {
    const monthStr = currentMonth.toString().padStart(2, '0');
    const actualDay = getEffectiveDayOfMonth(currentYear, currentMonth, day).toString().padStart(2, '0');
    const txDate = `${currentYear}-${monthStr}-${actualDay}`;
    const instAmount = i === totalInstallments ? lastAmount : monthlyAmount;

    // Calcular la fecha de pago bancaria según el ciclo de la tarjeta
    const paymentDueDate = calculatePaymentDueDate(txDate, method);
    const id = generateUUID();
    const instNotes = `${baseTx.notes || ''} [isInstallment:true] [instNum:${i}] [instTotal:${totalInstallments}] [planId:${planId}] [origTotal:${totalAmount}]`.trim();

    results.push({
      ...baseTx,
      id,
      date: txDate,
      originalAmount: instAmount,
      exchangeRate,
      amountPen: baseTx.currency === 'USD' ? Number((instAmount * exchangeRate).toFixed(2)) : instAmount,
      paymentDueDate,
      isInstallment: true,
      totalInstallments,
      currentInstallment: i,
      installmentPlanId: planId,
      originalTotalAmount: totalAmount,
      hasInterest: Boolean(monthlyInstallmentOverride && monthlyInstallmentOverride > (totalAmount / totalInstallments + 0.05)),
      description: `${baseTx.description} (Cuota ${i}/${totalInstallments})`,
      notes: instNotes
    });

    // Avanzar 1 mes
    currentMonth += 1;
    if (currentMonth > 12) {
      currentMonth = 1;
      currentYear += 1;
    }
  }

  return results;
}

/**
 * Detecta de forma resiliente si una transacción corresponde a una cuota de compra en cuotas
 */
export function isInstallmentTx(t: Transaction): boolean {
  return (
    !!t.isInstallment ||
    (typeof t.notes === 'string' && t.notes.includes('[isInstallment:true]')) ||
    /\(Cuota\s+\d+[\s/de]+\d+\)/i.test(t.description || '')
  );
}

/**
 * Obtiene la descripción base limpia de una compra en cuotas, removiendo '(Cuota X/Y)'
 */
export function getInstallmentBaseDescription(description?: string): string {
  return (description || '').replace(/\(Cuota\s+\d+[\s/de]+\d+\)/i, '').trim();
}

/**
 * Identifica de forma unívoca, canónica y persistente el ID del plan de cuotas al que pertenece una transacción.
 * Si se pasa la lista de transacciones contextual, enlaza bidireccionalmente cuotas huérfanas
 * que pertenezcan a la misma compra base (misma tarjeta y descripción base limpia).
 */
export function getInstallmentPlanId(t: Transaction, allTxs?: Transaction[]): string {
  if (t.installmentPlanId) return t.installmentPlanId;
  if (typeof t.notes === 'string') {
    const m = t.notes.match(/\[planId:([^\]]+)\]/);
    if (m && m[1]) return m[1];
  }
  const clean = getInstallmentBaseDescription(t.description || 'plan').toLowerCase().replace(/[^a-z0-9]+/g, '_').trim();
  
  if (allTxs && allTxs.length > 0) {
    const match = allTxs.find(other => 
      other.id !== t.id &&
      (other.paymentMethodId === t.paymentMethodId) &&
      isInstallmentTx(other) &&
      getInstallmentBaseDescription(other.description).toLowerCase().replace(/[^a-z0-9]+/g, '_').trim() === clean &&
      (other.installmentPlanId || (typeof other.notes === 'string' && other.notes.includes('[planId:')))
    );
    if (match) {
      if (match.installmentPlanId) return match.installmentPlanId;
      const m = (match.notes || '').match(/\[planId:([^\]]+)\]/);
      if (m && m[1]) return m[1];
    }
  }

  return `plan_${t.paymentMethodId}_${clean}`;
}

/**
 * Obtiene todos los planes de compras en cuotas activos con cuotas pendientes para una tarjeta
 */
export function getActiveInstallmentPlansForCard(
  cardId: string,
  allTransactions: Transaction[],
  cards?: PaymentMethod[],
  referenceDateStr?: string,
  cardPayments?: CardPayment[],
  cardAmortization?: CardAmortizationSchedule
): ActiveInstallmentPlanInfo[] {
  const targetCard = cards?.find(c => c.id === cardId);
  const matchesCard = (txMethodId?: string) =>
    txMethodId === cardId ||
    (!!targetCard && typeof txMethodId === 'string' && txMethodId.toLowerCase().includes(targetCard.name.toLowerCase()));

  const now = new Date();
  const sysTodayStr = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`;
  const todayStr = referenceDateStr || sysTodayStr;

  // Filtrar transacciones de cuotas de la tarjeta que no sean devoluciones
  const installmentTxs = allTransactions.filter(t => matchesCard(t.paymentMethodId) && isInstallmentTx(t) && !t.isRefund);

  // Amortización para verificar si cuotas de ciclos pasados ya fueron pagadas
  const schedule = cardAmortization || (cardPayments && cards ? computeCardBillingAmortization({
    transactions: allTransactions,
    cardPayments,
    paymentMethods: cards
  }) : undefined);

  const isTxPending = (t: Transaction): boolean => {
    const dd = t.paymentDueDate || (targetCard ? calculatePaymentDueDate(t.date, targetCard) : t.date);
    if (dd >= todayStr) return true;
    if (schedule) {
      const dueMonth = dd.slice(0, 7);
      const cov = schedule.byCardAndMonth.get(`${cardId}_${dueMonth}`);
      if (cov?.isCovered) return false;
      return true;
    }
    return false;
  };

  // Agrupar por ID de plan canónico unificado
  const groupsByPlan = new Map<string, Transaction[]>();
  for (const tx of installmentTxs) {
    const pid = getInstallmentPlanId(tx, installmentTxs);
    const existing = groupsByPlan.get(pid) || [];
    existing.push(tx);
    groupsByPlan.set(pid, existing);
  }

  const results: ActiveInstallmentPlanInfo[] = [];

  groupsByPlan.forEach((groupTxs, planId) => {
    groupTxs.sort((a, b) => (a.paymentDueDate || a.date).localeCompare(b.paymentDueDate || b.date));

    // Cuotas pendientes de pago en el cronograma
    const pendingTxs = groupTxs.filter(isTxPending);
    if (pendingTxs.length === 0) return;

    const firstPending = pendingTxs[0];
    const currency = firstPending.currency || 'PEN';
    const description = getInstallmentBaseDescription(firstPending.description) || 'Compra en cuotas';

    // Determinar totalInstallments de forma resiliente
    let totalInstallments = Math.max(
      ...groupTxs.map(t => t.totalInstallments || 0),
      ...groupTxs.map(t => {
        const m = (t.description || '').match(/\(Cuota\s+\d+[\s/de]+(\d+)\)/i);
        return m ? parseInt(m[1], 10) : 0;
      }),
      groupTxs.length
    );
    if (totalInstallments < groupTxs.length) {
      totalInstallments = groupTxs.length;
    }

    const remainingInstallments = pendingTxs.length;
    const currentInstallment = firstPending.currentInstallment || (totalInstallments - remainingInstallments + 1);

    const remainingDebt = Math.round(
      pendingTxs.reduce((sum, t) => sum + (currency === 'USD' ? (t.originalAmount || 0) : (t.amountPen || 0)), 0) * 100
    ) / 100;

    const monthlyAmount = currency === 'USD' ? (firstPending.originalAmount || 0) : (firstPending.amountPen || 0);
    const nextDueDate = firstPending.paymentDueDate || (targetCard ? calculatePaymentDueDate(firstPending.date, targetCard) : firstPending.date);

    const breakdown = computeInstallmentPlanBreakdown(groupTxs, targetCard);
    const currentDebt = Math.round(
      pendingTxs.reduce((sum, t) => {
        const full = currency === 'USD' ? (t.originalAmount || 0) : (t.amountPen || 0);
        const split = breakdown?.hasInterest ? breakdown.splits.get(t.id) : undefined;
        return sum + (split && !isInstallmentBilled(t, targetCard, todayStr) ? split.capital : full);
      }, 0) * 100
    ) / 100;

    results.push({
      planId,
      description,
      totalInstallments,
      remainingInstallments,
      currentInstallment,
      monthlyAmount,
      remainingDebt,
      currency,
      nextDueDate,
      futureTransactionIds: pendingTxs.map(t => t.id),
      purchaseAmount: breakdown?.purchaseAmount,
      totalWithInterest: breakdown?.totalWithInterest,
      totalInterest: breakdown?.totalInterest,
      hasInterest: breakdown?.hasInterest,
      currentDebt
    });
  });

  return results.sort((a, b) => (a.nextDueDate || '').localeCompare(b.nextDueDate || ''));
}

/**
 * Aplica amortización anticipada (prepago) a un plan de compra en cuotas bajo normativa bancaria:
 * - REDUCE_TERM (Reducir plazo): Amortiza el capital de las últimas cuotas del cronograma,
 *   eliminando cuotas del final y manteniendo fija la cuota mensual de los meses intermedios.
 * - REDUCE_AMOUNT (Reducir cuota): Mantiene el plazo original de cuotas pendientes y recalcula
 *   hacia abajo el importe de cada una de las cuotas restantes.
 */
export function applyInstallmentPrepayment(params: ApplyPrepaymentParams): ApplyPrepaymentResult {
  const { allTransactions, planId, mode, paymentDate, cardPayments, paymentMethods, cardAmortization, prepaymentId } = params;
  const now = new Date();
  const sysTodayStr = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`;
  const todayStr = paymentDate || sysTodayStr;

  const planTxs = allTransactions.filter(t => isInstallmentTx(t) && getInstallmentPlanId(t, allTransactions) === planId);
  if (planTxs.length === 0 || params.prepaymentAmount <= 0) {
    return {
      updatedTransactions: [],
      deletedTransactionIds: [],
      newTransactionsList: allTransactions,
      summary: {
        planDescription: 'Plan no encontrado',
        previousRemainingDebt: 0,
        newRemainingDebt: 0
      }
    };
  }

  const baseDesc = getInstallmentBaseDescription(planTxs[0].description) || 'Compra en cuotas';
  const currency = planTxs[0].currency || 'PEN';

  // El abono puede venir en otra moneda que el plan (p. ej. soles para un plan en
  // dólares): se convierte con el TC del abono, o con el del plan si el abono es en soles.
  const planRate = planTxs.find(t => t.currency === 'USD' && t.exchangeRate > 1)?.exchangeRate || FALLBACK_USD_PEN_RATE;
  const payCurrency = params.prepaymentCurrency || currency;
  let prepaymentAmount = params.prepaymentAmount;
  if (payCurrency !== currency) {
    const rate = payCurrency === 'USD' && params.exchangeRate && params.exchangeRate > 1 ? params.exchangeRate : planRate;
    prepaymentAmount = Math.round((currency === 'USD' ? prepaymentAmount / rate : prepaymentAmount * rate) * 100) / 100;
  }

  // Cada cambio queda marcado con el id del abono para poder deshacer solo este prepago.
  const tagId = prepaymentId ? ` #${prepaymentId}` : '';
  const liquidated: LiquidatedInstallment[] = [];

  const schedule = cardAmortization || (cardPayments && paymentMethods ? computeCardBillingAmortization({
    transactions: allTransactions,
    cardPayments,
    paymentMethods
  }) : undefined);

  const isTxPending = (t: Transaction): boolean => {
    const dd = t.paymentDueDate || t.date;
    if (dd >= todayStr) return true;
    if (schedule) {
      const cardId = t.paymentMethodId;
      const dueMonth = dd.slice(0, 7);
      const cov = schedule.byCardAndMonth.get(`${cardId}_${dueMonth}`);
      if (cov?.isCovered) return false;
      return true;
    }
    return false;
  };

  const pendingTxs = planTxs.filter(isTxPending).sort((a, b) => (a.paymentDueDate || a.date).localeCompare(b.paymentDueDate || b.date));
  const paidPastTxs = planTxs.filter(t => !isTxPending(t)).sort((a, b) => (a.paymentDueDate || a.date).localeCompare(b.paymentDueDate || b.date));

  const prevRemainingDebt = Math.round(
    pendingTxs.reduce((sum, t) => sum + (currency === 'USD' ? (t.originalAmount || 0) : (t.amountPen || 0)), 0) * 100
  ) / 100;

  const deletedTransactionIds: string[] = [];
  const updatedTransactions: Transaction[] = [];

  if (mode === 'REDUCE_TERM') {
    // Amortizar cuotas empezando desde la última hacia atrás (SBS / práctica bancaria)
    const survivingPending = [...pendingTxs];
    let fundsToApply = prepaymentAmount;

    while (fundsToApply > 0 && survivingPending.length > 0) {
      const lastTx = survivingPending[survivingPending.length - 1];
      const lastTxAmt = currency === 'USD' ? (lastTx.originalAmount || 0) : (lastTx.amountPen || 0);

      if (fundsToApply >= lastTxAmt - 0.009) {
        // Cuota completamente liquidada: se elimina, guardando lo necesario para recrearla
        deletedTransactionIds.push(lastTx.id);
        liquidated.push({
          id: lastTx.id,
          date: lastTx.date,
          paymentDueDate: lastTx.paymentDueDate,
          originalAmount: lastTx.originalAmount,
          amountPen: lastTx.amountPen,
          exchangeRate: lastTx.exchangeRate,
          createdAt: lastTx.createdAt
        });
        survivingPending.pop();
        fundsToApply = Math.max(0, fundsToApply - lastTxAmt);
      } else {
        // Cuota parcialmente amortizada: se reduce su importe
        const newAmt = Math.round((lastTxAmt - fundsToApply) * 100) / 100;
        fundsToApply = 0;
        const updatedLast: Transaction = {
          ...lastTx,
          originalAmount: newAmt,
          amountPen: currency === 'USD' ? Math.round(newAmt * (lastTx.exchangeRate || 1) * 100) / 100 : newAmt,
          notes: `${lastTx.notes || ''} [prepago: cuota reducida de ${lastTxAmt} a ${newAmt}${tagId}]`.trim()
        };
        survivingPending[survivingPending.length - 1] = updatedLast;
        updatedTransactions.push(updatedLast);
      }
    }

    // Nuevo total de cuotas del cronograma tras la reducción de plazo
    const newTotalInstallments = paidPastTxs.length + survivingPending.length;

    // Actualizar numeración (Cuota X/Y) y totalInstallments en cuotas pendientes sobrevivientes
    for (let i = 0; i < survivingPending.length; i++) {
      const tx = survivingPending[i];
      const instNum = paidPastTxs.length + i + 1;
      const newDesc = `${baseDesc} (Cuota ${instNum}/${newTotalInstallments})`;
      const existingIdx = updatedTransactions.findIndex(u => u.id === tx.id);
      const baseObj = existingIdx >= 0 ? updatedTransactions[existingIdx] : tx;

      if (baseObj.description !== newDesc || baseObj.totalInstallments !== newTotalInstallments) {
        const item: Transaction = {
          ...baseObj,
          currentInstallment: instNum,
          totalInstallments: newTotalInstallments,
          description: newDesc
        };
        if (existingIdx >= 0) {
          updatedTransactions[existingIdx] = item;
        } else {
          updatedTransactions.push(item);
        }
      }
    }

    // Sincronizar también el totalInstallments en las cuotas históricas ya pagadas para consistencia
    for (let i = 0; i < paidPastTxs.length; i++) {
      const tx = paidPastTxs[i];
      const instNum = i + 1;
      const newDesc = `${baseDesc} (Cuota ${instNum}/${newTotalInstallments})`;
      if (tx.totalInstallments !== newTotalInstallments || tx.description !== newDesc) {
        updatedTransactions.push({
          ...tx,
          currentInstallment: instNum,
          totalInstallments: newTotalInstallments,
          description: newDesc
        });
      }
    }
  } else {
    // REDUCE_AMOUNT: Mantener el plazo y recalcular el importe de cada cuota pendiente restante
    const count = pendingTxs.length;
    if (count > 0) {
      const newTotalDebt = Math.max(0, Math.round((prevRemainingDebt - prepaymentAmount) * 100) / 100);
      const rawMonthly = newTotalDebt / count;
      const roundedMonthly = Math.round(rawMonthly * 100) / 100;

      for (let i = 0; i < count; i++) {
        const tx = pendingTxs[i];
        const isLast = i === count - 1;
        // La última cuota absorbe cualquier céntimo por redondeo
        const txAmt = isLast ? Math.round((newTotalDebt - roundedMonthly * (count - 1)) * 100) / 100 : roundedMonthly;
        const oldAmt = currency === 'USD' ? (tx.originalAmount || 0) : (tx.amountPen || 0);

        updatedTransactions.push({
          ...tx,
          originalAmount: txAmt,
          amountPen: currency === 'USD' ? Math.round(txAmt * (tx.exchangeRate || 1) * 100) / 100 : txAmt,
          notes: `${tx.notes || ''} [prepago: cuota mensual reducida de ${oldAmt} a ${txAmt}${tagId}]`.trim()
        });
      }
    }
  }

  const newRemainingDebt = Math.max(0, Math.round((prevRemainingDebt - prepaymentAmount) * 100) / 100);

  const deletedSet = new Set(deletedTransactionIds);
  const updatedMap = new Map(updatedTransactions.map(t => [t.id, t]));

  const newTransactionsList = allTransactions
    .filter(t => !deletedSet.has(t.id))
    .map(t => updatedMap.get(t.id) || t);

  const templateTx = planTxs[0];
  const undo: PrepaymentUndoInfo = {
    planId,
    liquidated,
    template: {
      description: baseDesc,
      categoryId: templateTx.categoryId,
      paymentMethodId: templateTx.paymentMethodId,
      currency,
      originalTotalAmount: templateTx.originalTotalAmount,
      hasInterest: templateTx.hasInterest
    }
  };

  return {
    updatedTransactions,
    deletedTransactionIds,
    newTransactionsList,
    undo,
    summary: {
      planDescription: baseDesc,
      previousRemainingDebt: prevRemainingDebt,
      newRemainingDebt,
      eliminatedCount: deletedTransactionIds.length,
      newMonthlyAmount:
        mode === 'REDUCE_AMOUNT' && pendingTxs.length > 0
          ? Math.round((newRemainingDebt / pendingTxs.length) * 100) / 100
          : undefined
    }
  };
}

export interface RevertPrepaymentResult {
  updatedTransactions: Transaction[];
  /** Cuotas liquidadas por el prepago que se vuelven a crear al revertirlo. */
  createdTransactions: Transaction[];
  newTransactionsList: Transaction[];
}

// Nota que deja un prepago en cada cuota que modifica. Los prepagos nuevos terminan
// en "#<id del abono>"; los antiguos no tienen id.
const prepagoTagRegex = () =>
  /\[prepago:\s*(?:cuota mensual reducida de|cuota reducida de)\s*([\d.]+)\s*a\s*([\d.]+)([^\]]*)\]/gi;
const PREPAGO_ID_RE = /#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const withInstallmentAmount = (tx: Transaction, amount: number, notes: string): Transaction => {
  const amt = Math.round(amount * 100) / 100;
  return {
    ...tx,
    originalAmount: amt,
    amountPen: tx.currency === 'USD' ? Math.round(amt * (tx.exchangeRate || 1) * 100) / 100 : amt,
    notes: notes.replace(/\s{2,}/g, ' ').trim() || undefined
  };
};

/** Serializa los datos para deshacer un prepago como etiqueta de las notas del abono. */
export function encodePrepaymentUndo(info: PrepaymentUndoInfo): string {
  return `[undo:${encodeURIComponent(JSON.stringify(info))}]`;
}

/** Lee los datos para deshacer un prepago desde las notas de su abono (null si no hay). */
export function decodePrepaymentUndo(notes?: string): PrepaymentUndoInfo | null {
  const match = (notes || '').match(/\[undo:([^\]\s]+)\]/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(match[1]));
    return parsed && typeof parsed.planId === 'string' && Array.isArray(parsed.liquidated) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Revierte UN prepago de un plan de compras en cuotas.
 *
 * - Prepago nuevo (con id): suma de vuelta a cada cuota lo que ESTE prepago le
 *   descontó y quita solo su nota, sin tocar otros prepagos del mismo plan. Las
 *   cuotas que liquidó ("reducir plazo") se recrean desde `undo` y el plan se
 *   renumera (Cuota i/N).
 * - Prepago antiguo (sin id): vuelve cada cuota al importe previo al primer prepago
 *   antiguo, solo dentro de su plan.
 * Sin plan identificable no se modifica nada.
 */
export function revertInstallmentPrepayment(params: {
  allTransactions: Transaction[];
  planId?: string;
  prepaymentId?: string;
  undo?: PrepaymentUndoInfo | null;
}): RevertPrepaymentResult {
  const { allTransactions, prepaymentId, undo } = params;
  const planId = params.planId || undo?.planId;
  if (!planId) {
    return { updatedTransactions: [], createdTransactions: [], newTransactionsList: allTransactions };
  }

  const inPlan = (tx: Transaction, list: Transaction[]) =>
    isInstallmentTx(tx) && getInstallmentPlanId(tx, list) === planId;
  const marker = prepaymentId ? `#${prepaymentId.toLowerCase()}` : '';
  const hasOwnTags = !!marker && allTransactions.some(tx => inPlan(tx, allTransactions) && (tx.notes || '').toLowerCase().includes(marker));
  const isNewFormat = !!undo || hasOwnTags;

  const updated = new Map<string, Transaction>();
  let list = allTransactions.map(tx => {
    if (!inPlan(tx, allTransactions) || !(tx.notes || '').includes('[prepago:')) return tx;
    let amount = tx.originalAmount;
    let changed = false;
    let firstLegacyFrom: number | null = null;

    const notes = (tx.notes || '').replace(prepagoTagRegex(), (full, from: string, to: string, rest: string) => {
      if (isNewFormat) {
        if (!marker || !rest.toLowerCase().includes(marker)) return full;
        amount += parseFloat(from) - parseFloat(to);
        changed = true;
        return '';
      }
      if (PREPAGO_ID_RE.test(rest)) return full;
      if (firstLegacyFrom === null) firstLegacyFrom = parseFloat(from);
      changed = true;
      return '';
    });
    if (firstLegacyFrom !== null) amount = firstLegacyFrom;
    if (!changed || !(amount > 0)) return tx;

    const next = withInstallmentAmount(tx, amount, notes);
    updated.set(tx.id, next);
    return next;
  });

  // Recrear las cuotas que el prepago liquidó ("reducir plazo")
  let created: Transaction[] = [];
  if (undo && undo.liquidated.length > 0) {
    const existingIds = new Set(list.map(t => t.id));
    const base = list.find(t => inPlan(t, list));
    const tpl = undo.template;
    const origTotal = base?.originalTotalAmount ?? tpl?.originalTotalAmount;
    created = undo.liquidated
      .filter(l => !existingIds.has(l.id))
      .map(l => ({
        id: l.id,
        date: l.date,
        description: base?.description || tpl?.description || 'Compra en cuotas',
        categoryId: base?.categoryId || tpl?.categoryId || '',
        paymentMethodId: base?.paymentMethodId || tpl?.paymentMethodId || '',
        currency: base?.currency || tpl?.currency || 'PEN',
        originalAmount: l.originalAmount,
        exchangeRate: l.exchangeRate,
        amountPen: l.amountPen,
        paymentDueDate: l.paymentDueDate,
        isInstallment: true,
        installmentPlanId: planId,
        originalTotalAmount: origTotal,
        hasInterest: base?.hasInterest ?? tpl?.hasInterest,
        notes: `[isInstallment:true] [instNum:0] [instTotal:0] [planId:${planId}]${origTotal ? ` [origTotal:${origTotal}]` : ''}`,
        createdAt: l.createdAt
      }));
    list = [...list, ...created];

    // Renumerar el plan completo por fecha de vencimiento (Cuota i/N)
    const planTxs = list
      .filter(t => inPlan(t, list))
      .sort((a, b) => (a.paymentDueDate || a.date).localeCompare(b.paymentDueDate || b.date) || a.date.localeCompare(b.date));
    const total = planTxs.length;
    const baseDesc = getInstallmentBaseDescription(base?.description || tpl?.description) || 'Compra en cuotas';
    const renumbered = new Map<string, Transaction>();
    planTxs.forEach((t, i) => {
      const n = i + 1;
      const description = `${baseDesc} (Cuota ${n}/${total})`;
      const notes = (t.notes || '')
        .replace(/\[instNum:\d+\]/, `[instNum:${n}]`)
        .replace(/\[instTotal:\d+\]/, `[instTotal:${total}]`);
      if (t.description !== description || t.currentInstallment !== n || t.totalInstallments !== total || notes !== (t.notes || '')) {
        renumbered.set(t.id, { ...t, description, currentInstallment: n, totalInstallments: total, notes: notes || undefined });
      }
    });
    list = list.map(t => renumbered.get(t.id) || t);
    const createdIds = new Set(created.map(c => c.id));
    created = created.map(c => renumbered.get(c.id) || c);
    renumbered.forEach((t, id) => { if (!createdIds.has(id)) updated.set(id, t); });
  }

  return {
    updatedTransactions: Array.from(updated.values()),
    createdTransactions: created,
    newTransactionsList: list
  };
}

/**
 * Repara una cuota con notas de prepagos cuyo abono ya no existe (borrado desde otro
 * dispositivo o con una versión anterior): devuelve la cuota corregida o null si no
 * hay nada que reparar. Solo debe usarse con TODO el historial de abonos cargado.
 */
export function healOrphanPrepaymentTags(
  t: Transaction,
  existingPaymentIds: Set<string>,
  planHasActivePrepayment: boolean
): Transaction | null {
  if (!isInstallmentTx(t) || !(t.notes || '').includes('[prepago:')) return null;
  let amount = t.originalAmount;
  let changed = false;
  let firstLegacyFrom: number | null = null;

  const notes = (t.notes || '').replace(prepagoTagRegex(), (full, from: string, to: string, rest: string) => {
    const idMatch = rest.match(PREPAGO_ID_RE);
    if (idMatch) {
      if (existingPaymentIds.has(idMatch[1].toLowerCase())) return full;
      amount += parseFloat(from) - parseFloat(to);
      changed = true;
      return '';
    }
    // Prepago antiguo sin id: solo se repara si el plan ya no tiene ningún prepago
    if (planHasActivePrepayment) return full;
    if (firstLegacyFrom === null) firstLegacyFrom = parseFloat(from);
    changed = true;
    return '';
  });
  if (firstLegacyFrom !== null) amount = firstLegacyFrom;
  if (!changed || !(amount > 0)) return null;
  return withInstallmentAmount(t, amount, notes);
}

export function formatSoles(amount?: number | null): string {
  const num = typeof amount === 'number' && !isNaN(amount) ? amount : 0;
  return `S/ ${num.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Evalúa la liquidez real a la FECHA DE PAGO de cada tarjeta de crédito frente
 * a la fecha de abono del sueldo (análisis de desfase de flujo de caja).
 *
 * Resuelve el "espejismo de fin de mes": si una tarjeta vence el día 15 y el sueldo
 * ingresa el día 30, el saldo proyectado a fin de mes puede ser positivo, pero en la
 * fecha exacta del vencimiento la persona no tendrá liquidez suficiente.
 */
export function evaluateCardsLiquidityCoverage(params: {
  paymentPlans: {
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
    isOverdue: boolean;
    nextCloseDate: string | null;
    scorePayByDate: string | null;
  }[];
  currentDebitBalanceToday: number;
  projectedDebitBalanceMonthEnd: number;
  salaries: { id: string; source: string; amount: number; payDay: number }[];
  /** Sueldo total configurado por mes (YYYY-MM). Si un mes no está, se usa `salaries`. */
  monthlySalaries?: Record<string, number>;
  otherIncomes?: OtherIncome[];
  allOtherIncomes?: OtherIncome[];
  paymentMethods?: PaymentMethod[];
  payables?: Payable[];
  receivables?: Receivable[];
  monthTransactions?: Transaction[];
  allTransactions?: Transaction[];
  /** Fecha de HOY real (YYYY-MM-DD). La evaluación siempre parte de hoy, no del mes visible. */
  currentDateStr: string;
  currentYear: number;
  currentMonth: number;
}): CardsGlobalLiquidityAssessment {
  const {
    paymentPlans,
    currentDebitBalanceToday,
    projectedDebitBalanceMonthEnd,
    salaries,
    monthlySalaries = {},
    otherIncomes = [],
    allOtherIncomes,
    paymentMethods = [],
    payables = [],
    receivables = [],
    monthTransactions = [],
    allTransactions,
    currentDateStr,
    currentYear,
    currentMonth
  } = params;

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const pad2 = (n: number) => n.toString().padStart(2, '0');
  const shortDate = (iso: string) => {
    const [, m, d] = iso.split('-');
    return `${d}/${m}`;
  };

  const todayStr = currentDateStr || `${currentYear}-${pad2(currentMonth)}-01`;
  const [curY, curM, curD] = todayStr.split('-').map(Number);

  const effectiveOtherIncomes = allOtherIncomes && allOtherIncomes.length > 0 ? allOtherIncomes : otherIncomes;
  const effectiveTransactions = allTransactions && allTransactions.length > 0 ? allTransactions : monthTransactions;

  const debitMethodIds = new Set(
    paymentMethods
      .filter(pm => pm.type === 'debit' || pm.type === 'cash')
      .map(pm => pm.id)
  );

  const isDebitExpense = (pmId?: string) => {
    if (!pmId) return false;
    if (pmId === 'pm-1' || pmId.includes('deb') || pmId.includes('cash')) return true;
    return debitMethodIds.has(pmId);
  };

  // 1. Sueldo principal y calendario de abonos
  const primarySalary = salaries[0] || { amount: 2126.49, payDay: 30 };
  const primaryPayDay = primarySalary.payDay || 30;
  const effectiveSalaryDay = getEffectiveDayOfMonth(curY, curM, primaryPayDay);
  const totalSalaries = salaries.reduce((acc, s) => acc + (s.amount || 0), 0);
  const isSalaryCreditedToday = curD >= effectiveSalaryDay;

  /** Abonos de sueldo (fecha y monto) de un mes dado. */
  const salaryCreditsForMonth = (y: number, m: number): { date: string; amount: number }[] => {
    const key = `${y}-${pad2(m)}`;
    if (Object.prototype.hasOwnProperty.call(monthlySalaries, key)) {
      const day = getEffectiveDayOfMonth(y, m, primaryPayDay);
      return [{ date: `${key}-${pad2(day)}`, amount: monthlySalaries[key] || 0 }];
    }
    return salaries.map(sal => {
      const day = getEffectiveDayOfMonth(y, m, sal.payDay || 30);
      return { date: `${key}-${pad2(day)}`, amount: sal.amount || 0 };
    });
  };

  /** Primer sueldo con monto que entra estrictamente después de `dateStr` (busca hasta 3 meses). */
  const firstSalaryAfter = (dateStr: string): string | null => {
    let [y, m] = dateStr.split('-').map(Number);
    for (let i = 0; i < 4; i++) {
      const credits = salaryCreditsForMonth(y, m)
        .filter(c => c.amount > 0.005 && c.date > dateStr)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (credits.length > 0) return credits[0].date;
      m++;
      if (m > 12) { m = 1; y++; }
    }
    return null;
  };

  const upcomingSalaryDate = firstSalaryAfter(todayStr) || `${curY}-${pad2(curM)}-${pad2(effectiveSalaryDay)}`;

  /** Entradas y salidas de la cuenta débito en el intervalo (from, to]. */
  const periodFlows = (from: string, to: string) => {
    let inflows = 0;
    let outflows = 0;
    let extraIncomes = 0;
    if (to <= from) return { inflows, outflows, extraIncomes };

    // A. Ingresos adicionales (bonos, freelance, CTS, etc.)
    effectiveOtherIncomes.forEach(oi => {
      const incDate = oi.receivedDate;
      if (incDate && incDate > from && incDate <= to) {
        inflows += oi.amount || 0;
        extraIncomes += oi.amount || 0;
      }
    });

    // B. Cobranzas que vencen en el intervalo
    receivables.forEach(r => {
      if (r.dueDate && r.dueDate > from && r.dueDate <= to && r.status !== 'paid') {
        const rem = r.remainingAmount ?? 0;
        inflows += r.currency === 'USD' ? rem * (r.exchangeRate || FALLBACK_USD_PEN_RATE) : rem;
      }
    });

    // C. Sueldos de cada mes que cae en el intervalo
    let [iterY, iterM] = from.split('-').map(Number);
    const [endY, endM] = to.split('-').map(Number);
    while (iterY < endY || (iterY === endY && iterM <= endM)) {
      salaryCreditsForMonth(iterY, iterM).forEach(c => {
        if (c.date > from && c.date <= to) inflows += c.amount;
      });
      iterM++;
      if (iterM > 12) { iterM = 1; iterY++; }
    }

    // D. Deudas personales que vencen en el intervalo
    payables.forEach(p => {
      if (p.dueDate && p.dueDate > from && p.dueDate <= to && p.status !== 'PAID') {
        const rem = p.remainingAmount ?? (p.totalAmount ?? p.originalAmount ?? 0);
        outflows += p.currency === 'USD' ? rem * (p.exchangeRate || FALLBACK_USD_PEN_RATE) : rem;
      }
    });

    // E. Gastos con débito o efectivo registrados en el intervalo
    effectiveTransactions.forEach(t => {
      if (isDebitExpense(t.paymentMethodId) && t.date > from && t.date <= to) {
        outflows += t.isRefund ? -Math.abs(t.amountPen) : t.amountPen;
      }
    });

    return { inflows, outflows, extraIncomes };
  };

  // 2. Tarjetas ordenadas por fecha de vencimiento ascendente
  const sortedPlans = [...paymentPlans].sort((a, b) => {
    const dueA = a.nextDueDate || '9999-12-31';
    const dueB = b.nextDueDate || '9999-12-31';
    return dueA.localeCompare(dueB);
  });
  const plansWithDue = sortedPlans.filter(p => p.nextDueAmount > 0.005 && !!p.nextDueDate);

  /** Saldo neto que tendrá la cuenta en `dateStr` (puede ser negativo): hoy + flujos − pagos de tarjeta hasta esa fecha. */
  const netBalanceAt = (dateStr: string) => {
    const f = periodFlows(todayStr, dateStr);
    const cardsDue = plansWithDue
      .filter(p => (p.nextDueDate as string) <= dateStr)
      .reduce((acc, p) => acc + p.nextDueAmount, 0);
    return round2(currentDebitBalanceToday + f.inflows - f.outflows - cardsDue);
  };

  // runningAvailable: lo disponible para el siguiente pago (nunca negativo, así cada
  // tarjeta muestra solo lo que le falta a ella). netRunning: saldo real de la cuenta,
  // que sí puede quedar en negativo y sirve para hallar el punto más bajo.
  let runningAvailable = currentDebitBalanceToday;
  let netRunning = currentDebitBalanceToday;
  let lastEvaluatedDate = todayStr;
  let totalDueSoon = 0;
  let totalDueBeforeSalary = 0;
  let shortfallBeforeSalary = 0;
  let hasAnySalaryMismatch = false;
  let hasAnyDeficit = false;
  let lowestBalance = currentDebitBalanceToday;
  let lowestBalanceDate: string | null = null;
  let deficitAfterSalaryAmount = 0;
  const shortCards: { name: string; due: string }[] = [];

  const enrichedItems: CardPaymentPlanItem[] = [];

  for (const plan of sortedPlans) {
    const hasDue = plan.nextDueAmount > 0.005 && !!plan.nextDueDate;

    if (!hasDue) {
      enrichedItems.push({
        ...plan,
        liquidityCoverage: {
          status: 'PAID',
          estimatedDebitAtDueDate: round2(runningAvailable),
          requiredAmount: 0,
          shortfallAmount: 0,
          salaryPayDay: effectiveSalaryDay,
          salaryDate: upcomingSalaryDate,
          salaryIsAfterDue: false,
          salaryAmount: totalSalaries,
          projectedBalanceMonthEnd: projectedDebitBalanceMonthEnd,
          daysDiffSalaryVsDue: 0,
          headline: 'Al día',
          message: 'No tienes pagos pendientes.'
        }
      });
      continue;
    }

    const dueDate = plan.nextDueDate!;
    const dueAmt = plan.nextDueAmount;
    totalDueSoon += dueAmt;

    // Sueldo que llega justo después de este vencimiento: es el que "salva" el desfase
    const salaryAfterDue = firstSalaryAfter(dueDate);
    const salaryIsAfterDue = dueDate < upcomingSalaryDate;
    if (salaryIsAfterDue) totalDueBeforeSalary += dueAmt;

    const refSalaryDate = salaryAfterDue || upcomingSalaryDate;
    const dueTime = new Date(`${dueDate}T12:00:00`).getTime();
    const salaryTime = new Date(`${refSalaryDate}T12:00:00`).getTime();
    const daysDiffSalaryVsDue = Math.round((salaryTime - dueTime) / 86400000);

    const flows = periodFlows(lastEvaluatedDate, dueDate);
    const estimatedDebitAtDueDate = round2(runningAvailable + flows.inflows - flows.outflows);

    netRunning = round2(netRunning + flows.inflows - flows.outflows - dueAmt);
    if (netRunning < lowestBalance - 0.005) {
      lowestBalance = netRunning;
      lowestBalanceDate = dueDate;
    }

    let status: CardLiquidityStatus = 'COVERED';
    let shortfallAmount = 0;
    let headline = 'Te alcanza';
    let message = '';
    let actionTip: string | undefined;
    let remainingAfterPayment: number | undefined;

    if (estimatedDebitAtDueDate >= dueAmt) {
      remainingAfterPayment = Math.max(0, round2(estimatedDebitAtDueDate - dueAmt));
      runningAvailable = remainingAfterPayment;
      message = `Después de pagarla te quedan ${formatSoles(remainingAfterPayment)}.`;
    } else {
      shortfallAmount = round2(dueAmt - estimatedDebitAtDueDate);
      runningAvailable = 0;
      shortCards.push({ name: plan.cardName, due: dueDate });
      const availableLine = estimatedDebitAtDueDate > 0.005
        ? `Ese día tendrás ${formatSoles(estimatedDebitAtDueDate)} en tu cuenta.`
        : 'Ese día tu cuenta ya estará en cero.';

      // ¿El sueldo que llega después lo pone al día? Se mira el saldo real (con todos los
      // pagos de tarjeta que vencen antes) justo el día de ese sueldo.
      const balanceAfterSalary = salaryAfterDue ? netBalanceAt(salaryAfterDue) : null;

      if (balanceAfterSalary !== null && balanceAfterSalary >= 0) {
        status = 'SALARY_MISMATCH';
        hasAnySalaryMismatch = true;
        shortfallBeforeSalary += shortfallAmount;
        headline = 'Antes de tu sueldo';
        message = availableLine;
        actionTip = `Con tu sueldo del ${shortDate(salaryAfterDue as string)} te alcanza, pero llega después de esta fecha.`;
      } else {
        status = 'DEFICIT';
        hasAnyDeficit = true;
        headline = 'No te alcanza';
        message = availableLine;
        if (salaryAfterDue && balanceAfterSalary !== null) {
          actionTip = `Aun con tu sueldo del ${shortDate(salaryAfterDue)} no llegas a cubrirlo.`;
          deficitAfterSalaryAmount = Math.max(deficitAfterSalaryAmount, round2(-balanceAfterSalary));
        } else {
          actionTip = 'No tienes ingresos registrados que cubran este pago.';
          deficitAfterSalaryAmount = Math.max(deficitAfterSalaryAmount, round2(-netRunning));
        }
      }
    }

    lastEvaluatedDate = dueDate > lastEvaluatedDate ? dueDate : lastEvaluatedDate;

    enrichedItems.push({
      ...plan,
      liquidityCoverage: {
        status,
        estimatedDebitAtDueDate,
        requiredAmount: dueAmt,
        shortfallAmount,
        salaryPayDay: effectiveSalaryDay,
        salaryDate: refSalaryDate,
        salaryIsAfterDue,
        salaryAmount: totalSalaries,
        projectedBalanceMonthEnd: projectedDebitBalanceMonthEnd,
        daysDiffSalaryVsDue,
        headline,
        message,
        actionTip,
        remainingAfterPayment,
        includedExtraIncomes: flows.extraIncomes > 0.005 ? round2(flows.extraIncomes) : undefined
      }
    });
  }

  const gapSalaryDate = lowestBalanceDate && lowestBalance < 0 ? firstSalaryAfter(lowestBalanceDate) : null;
  // Tarjetas que no alcanzan y vencen antes de ese sueldo (o todas, si no hay sueldo a la vista)
  const gapCardNames = shortCards
    .filter(c => !gapSalaryDate || c.due < gapSalaryDate)
    .map(c => c.name);
  const allCovered = !hasAnySalaryMismatch && !hasAnyDeficit && totalDueSoon > 0;

  // Resumen en lenguaje simple (sin jerga bancaria)
  let summaryMessage = '';
  let recommendedAction: string | undefined;
  const cardsLabel = gapCardNames.length > 1
    ? `${gapCardNames.slice(0, -1).join(', ')} y ${gapCardNames[gapCardNames.length - 1]}`
    : (gapCardNames[0] || 'tus tarjetas');

  if (totalDueSoon <= 0.005) {
    summaryMessage = 'No tienes pagos de tarjeta pendientes.';
  } else if (hasAnyDeficit) {
    summaryMessage = gapSalaryDate
      ? `Aun con tu sueldo del ${shortDate(gapSalaryDate)} te faltarán ${formatSoles(deficitAfterSalaryAmount)} para pagar ${cardsLabel}.`
      : `Te faltarán ${formatSoles(deficitAfterSalaryAmount)} para pagar ${cardsLabel}.`;
  } else if (hasAnySalaryMismatch && gapSalaryDate) {
    summaryMessage = `Antes de tu sueldo del ${shortDate(gapSalaryDate)} te faltarán ${formatSoles(-lowestBalance)} para pagar ${cardsLabel}.`;
    recommendedAction = `Con tu sueldo del ${shortDate(gapSalaryDate)} te vuelve a alcanzar.`;
  } else if (allCovered) {
    summaryMessage = `Te alcanza para tus próximos pagos de tarjeta (${formatSoles(totalDueSoon)}).`;
  }

  return {
    items: enrichedItems,
    hasAnySalaryMismatch,
    hasAnyDeficit,
    allCovered,
    totalDueSoon: round2(totalDueSoon),
    totalDueBeforeSalary: round2(totalDueBeforeSalary),
    currentAvailableToday: round2(currentDebitBalanceToday),
    shortfallBeforeSalary: round2(shortfallBeforeSalary),
    primarySalaryPayDay: effectiveSalaryDay,
    primarySalaryAmount: totalSalaries,
    isSalaryCreditedToday,
    summaryMessage,
    recommendedAction,
    lowestBalance: round2(lowestBalance),
    lowestBalanceDate,
    gapSalaryDate,
    gapCardNames,
    deficitAfterSalaryAmount: round2(deficitAfterSalaryAmount)
  };
}

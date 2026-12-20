import type { ToolDef } from '../../../types';
import { A, B, I, N, O, S, fail, optBool, optNumber, optString, reqNumber, reqString, round, own } from '../util';

/** Illustrative fixed rates per 1 USD for the simulated converter (not live market data). */
const FX_PER_USD: Record<string, number> = {
  USD: 1, EUR: 0.92, GBP: 0.79, INR: 85, JPY: 150, AUD: 1.52, CAD: 1.36, SGD: 1.34, AED: 3.6725, CNY: 7.2, CHF: 0.88, SAR: 3.75,
};

export const financeTools: ToolDef[] = [
  {
    id: 'finance-loan-emi',
    name: 'Loan EMI Calculator',
    description: 'Calculates the equated monthly instalment (EMI), total payment and total interest for a loan, plus the first months of the amortization schedule. Use it for home, car or personal loan questions.',
    category: 'finance', risk: 'low', mode: 'local',
    input: O({ principal: N('Loan amount'), annualRate: N('Annual interest rate in percent, e.g. 8.5'), months: I('Tenure in months'), scheduleMonths: I('Schedule rows to return (0-12)', { default: 3 }) }, ['principal', 'annualRate', 'months']),
    output: O({
      emi: N('Monthly instalment'), totalPayment: N('EMI x months'), totalInterest: N('Total interest'),
      schedule: A(O({ month: I('Month'), interest: N('Interest part'), principal: N('Principal part'), balance: N('Balance after payment') }), 'First months of the schedule'),
    }),
    examples: [
      {
        input: { principal: 1000000, annualRate: 8.5, months: 240, scheduleMonths: 2 },
        output: {
          emi: 8678.23, totalPayment: 2082775.2, totalInterest: 1082775.2,
          schedule: [{ month: 1, interest: 7083.33, principal: 1594.9, balance: 998405.1 }, { month: 2, interest: 7072.04, principal: 1606.19, balance: 996798.91 }],
        },
      },
      { input: { principal: 12000, annualRate: 0, months: 12, scheduleMonths: 0 }, output: { emi: 1000, totalPayment: 12000, totalInterest: 0, schedule: [] } },
    ],
    run: (input) => {
      const p = reqNumber(input, 'principal', { min: 1 });
      const rate = reqNumber(input, 'annualRate', { min: 0, max: 100 });
      const n = reqNumber(input, 'months', { min: 1, max: 1200, integer: true });
      const rows = optNumber(input, 'scheduleMonths', 3, { min: 0, max: 12, integer: true });
      const r = rate / 12 / 100;
      const emiRaw = r === 0 ? p / n : (p * r * (1 + r) ** n) / ((1 + r) ** n - 1);
      const emi = round(emiRaw, 2);
      const schedule: { month: number; interest: number; principal: number; balance: number }[] = [];
      let bal = p;
      for (let m = 1; m <= Math.min(rows, n); m++) {
        const interest = round(bal * r, 2);
        const princ = round(emi - interest, 2);
        bal = round(bal - princ, 2);
        schedule.push({ month: m, interest, principal: princ, balance: bal });
      }
      return { emi, totalPayment: round(emi * n, 2), totalInterest: round(emi * n - p, 2), schedule };
    },
  },
  {
    id: 'finance-gst-calc',
    name: 'GST Calculator (India)',
    description: 'Adds or extracts Indian GST at a given rate, splitting into CGST+SGST (intra-state) or IGST (inter-state). Use it for invoices, quotes and price breakdowns in India.',
    category: 'finance', risk: 'low', mode: 'local',
    input: O({
      amount: N('Amount'), rate: N('GST rate in percent (e.g. 5, 12, 18, 28)'),
      inclusive: B('Amount already includes GST', { default: false }), interState: B('Inter-state supply (IGST)', { default: false }),
    }, ['amount', 'rate']),
    output: O({ baseAmount: N('Taxable value'), gstAmount: N('Total GST'), cgst: N('Central GST'), sgst: N('State GST'), igst: N('Integrated GST'), total: N('Amount incl. GST'), rate: N('Rate') }),
    examples: [
      { input: { amount: 1000, rate: 18 }, output: { baseAmount: 1000, gstAmount: 180, cgst: 90, sgst: 90, igst: 0, total: 1180, rate: 18 } },
      { input: { amount: 1180, rate: 18, inclusive: true, interState: true }, output: { baseAmount: 1000, gstAmount: 180, cgst: 0, sgst: 0, igst: 180, total: 1180, rate: 18 } },
    ],
    run: (input) => {
      const amount = reqNumber(input, 'amount', { min: 0 });
      const rate = reqNumber(input, 'rate', { min: 0, max: 100 });
      const inclusive = optBool(input, 'inclusive', false);
      const inter = optBool(input, 'interState', false);
      const base = inclusive ? amount / (1 + rate / 100) : amount;
      const gst = round(base * (rate / 100), 2);
      const half = round(gst / 2, 2);
      return {
        baseAmount: round(base, 2), gstAmount: gst, cgst: inter ? 0 : half, sgst: inter ? 0 : round(gst - half, 2), igst: inter ? gst : 0,
        total: round(inclusive ? amount : base + gst, 2), rate,
      };
    },
  },
  {
    id: 'finance-currency-format',
    name: 'Currency Format',
    description: 'Formats a number as money for a currency and locale (e.g. ₹12,34,567.89 in en-IN, $1,234.50 in en-US) using Intl. Use it when presenting amounts to users in reports or messages.',
    category: 'finance', risk: 'low', mode: 'local',
    input: O({ amount: N('Amount'), currency: S('ISO 4217 code', { default: 'USD' }), locale: S('BCP 47 locale', { default: 'en-US' }), compact: B('Compact notation like $1.2M', { default: false }) }, ['amount']),
    output: O({ formatted: S('Formatted amount'), currency: S('Currency'), locale: S('Locale') }),
    examples: [
      { input: { amount: 1234567.891, currency: 'INR', locale: 'en-IN' }, output: { formatted: '₹12,34,567.89', currency: 'INR', locale: 'en-IN' } },
      { input: { amount: 1234.5 }, output: { formatted: '$1,234.50', currency: 'USD', locale: 'en-US' } },
      { input: { amount: 1250000, compact: true }, output: { formatted: '$1.3M', currency: 'USD', locale: 'en-US' } },
    ],
    run: (input) => {
      const amount = reqNumber(input, 'amount');
      const currency = optString(input, 'currency', 'USD').toUpperCase();
      const locale = optString(input, 'locale', 'en-US');
      if (!/^[A-Z]{3}$/.test(currency)) fail('"currency" must be a 3-letter ISO 4217 code');
      const compact = optBool(input, 'compact', false);
      try {
        const formatted = new Intl.NumberFormat(locale, { style: 'currency', currency, ...(compact ? { notation: 'compact', maximumFractionDigits: 1 } : {}) }).format(amount);
        return { formatted, currency, locale };
      } catch (e) {
        fail(`Cannot format: ${(e as Error).message}`);
      }
    },
  },
  {
    id: 'finance-compound-interest',
    name: 'Compound Interest',
    description: 'Projects the future value of an investment with compounding and optional monthly contributions (SIP). Use it for savings goals, FD/SIP projections or comparing interest rates.',
    category: 'finance', risk: 'low', mode: 'local',
    input: O({
      principal: N('Initial amount'), annualRate: N('Annual rate in percent'), years: N('Years'),
      compoundsPerYear: I('Compounding periods per year', { default: 12 }), monthlyContribution: N('Contribution at the end of each month', { default: 0 }),
    }, ['principal', 'annualRate', 'years']),
    output: O({ futureValue: N('Value at the end'), totalContributions: N('Principal + contributions'), interestEarned: N('futureValue - totalContributions') }),
    examples: [
      { input: { principal: 100000, annualRate: 10, years: 5, compoundsPerYear: 1 }, output: { futureValue: 161051, totalContributions: 100000, interestEarned: 61051 } },
      { input: { principal: 0, annualRate: 12, years: 1, monthlyContribution: 1000 }, output: { futureValue: 12682.5, totalContributions: 12000, interestEarned: 682.5 } },
    ],
    run: (input) => {
      const p = reqNumber(input, 'principal', { min: 0 });
      const rate = reqNumber(input, 'annualRate', { min: -100, max: 1000 });
      const years = reqNumber(input, 'years', { min: 0, max: 200 });
      const n = optNumber(input, 'compoundsPerYear', 12, { min: 1, max: 365, integer: true });
      const pmt = optNumber(input, 'monthlyContribution', 0, { min: 0 });
      const r = rate / 100;
      const fvP = p * (1 + r / n) ** (n * years);
      const months = Math.round(years * 12);
      const i = (1 + r / n) ** (n / 12) - 1;
      const fvC = pmt === 0 ? 0 : i === 0 ? pmt * months : (pmt * ((1 + i) ** months - 1)) / i;
      const fv = fvP + fvC;
      const contrib = p + pmt * months;
      return { futureValue: round(fv, 2), totalContributions: round(contrib, 2), interestEarned: round(fv - contrib, 2) };
    },
  },
  {
    id: 'finance-roi',
    name: 'ROI & CAGR',
    description: 'Computes return on investment, profit and (with years) compound annual growth rate. Use it to evaluate investments, cost savings from automation or project payback.',
    category: 'finance', risk: 'low', mode: 'local',
    input: O({ initial: N('Initial value / cost'), final: N('Final value / return'), years: N('Holding period in years') }, ['initial', 'final']),
    output: O({ profit: N('final - initial'), roiPercent: N('ROI %'), cagrPercent: N('CAGR % (null without years)') }),
    examples: [
      { input: { initial: 1000, final: 1500, years: 2 }, output: { profit: 500, roiPercent: 50, cagrPercent: 22.47 } },
      { input: { initial: 200, final: 150 }, output: { profit: -50, roiPercent: -25, cagrPercent: null } },
    ],
    run: (input) => {
      const a = reqNumber(input, 'initial');
      const b = reqNumber(input, 'final');
      if (a <= 0) fail('"initial" must be greater than 0');
      const years = input.years === undefined ? null : reqNumber(input, 'years', { min: 0 });
      const cagr = years && years > 0 && b >= 0 ? round(((b / a) ** (1 / years) - 1) * 100, 2) : null;
      return { profit: round(b - a, 2), roiPercent: round(((b - a) / a) * 100, 2), cagrPercent: cagr };
    },
  },
  {
    id: 'finance-currency-convert',
    name: 'Currency Convert',
    description: 'Converts an amount between major currencies (USD, EUR, GBP, INR, JPY, AUD, CAD, SGD, AED, CNY, CHF, SAR) using fixed illustrative rates (simulated: not live market data). Use it for rough estimates only; say that rates are indicative.',
    category: 'finance', risk: 'low', mode: 'simulated',
    input: O({ amount: N('Amount'), from: S('Source currency code'), to: S('Target currency code') }, ['amount', 'from', 'to']),
    output: O({ amount: N('Input amount'), from: S('From'), to: S('To'), rate: N('Rate applied'), converted: N('Converted amount'), source: S('Rate source'), simulated: B('Always true') }),
    examples: [
      { input: { amount: 100, from: 'USD', to: 'INR' }, output: { amount: 100, from: 'USD', to: 'INR', rate: 85, converted: 8500, source: 'fixed-illustrative-rates', simulated: true } },
      { input: { amount: 50, from: 'eur', to: 'gbp' }, output: { amount: 50, from: 'EUR', to: 'GBP', rate: 0.858696, converted: 42.93, source: 'fixed-illustrative-rates', simulated: true } },
    ],
    run: (input) => {
      const amount = reqNumber(input, 'amount');
      const from = reqString(input, 'from').trim().toUpperCase();
      const to = reqString(input, 'to').trim().toUpperCase();
      for (const c of [from, to]) if (own(FX_PER_USD, c) === undefined) fail(`Unsupported currency "${c}". Supported: ${Object.keys(FX_PER_USD).join(', ')}`);
      const rate = FX_PER_USD[to] / FX_PER_USD[from];
      return { amount, from, to, rate: round(rate, 6), converted: round(amount * rate, 2), source: 'fixed-illustrative-rates', simulated: true };
    },
  },
];

// Cloud Function: computeLeaseMetrics
// Deterministic lease math with input sanitization. The AI calls this as a tool; it never does the arithmetic itself.
const functions = require('@google-cloud/functions-framework');

const FEE_BENCHMARKS = {
  acquisition: { low: 595, high: 995 },
  disposition: { low: 300, high: 500 },
  doc:         { low: 0,   high: 500 },
};

// Strip junk and coerce to a number (parse-level sanitization).
function num(v, fallback = 0) {
  const n = typeof v === 'string' ? parseFloat(v.replace(/[^0-9.\-]/g, '')) : v;
  return Number.isFinite(n) ? n : fallback;
}

// Clamp a value into a sane range and record it if it had to be corrected.
function clampVal(label, raw, lo, hi, notes) {
  if (!Number.isFinite(raw)) return 0;
  if (raw < lo) { notes.push(`${label} of ${raw} looked out of range and was treated as ${lo}.`); return lo; }
  if (raw > hi) { notes.push(`${label} of ${raw} looked out of range and was treated as ${hi}.`); return hi; }
  return raw;
}

// Reject clearly invalid required inputs before doing any math.
function validateLease(input) {
  const msrp = num(input.msrp, NaN);
  const term = num(input.termMonths, NaN);
  if (!Number.isFinite(msrp) || msrp <= 0 || msrp > 2000000) {
    return { ok: false, error: 'msrp must be a realistic positive dollar amount' };
  }
  if (!Number.isFinite(term) || term < 1 || term > 120) {
    return { ok: false, error: 'termMonths must be between 1 and 120' };
  }
  return { ok: true };
}

function aprNote(apr) {
  if (apr <= 3) return 'very low finance cost';
  if (apr <= 6) return 'reasonable finance cost';
  if (apr <= 9) return 'middle of the road';
  return 'expensive financing for a lease';
}

function computeLease(input) {
  const sanNotes = [];

  const msrp         = clampVal('MSRP', num(input.msrp), 0, 2000000, sanNotes);
  const sellingPrice = clampVal('Selling price', num(input.sellingPrice, msrp), 0, 2000000, sanNotes);
  const downPayment  = clampVal('Down payment', num(input.downPayment), 0, 500000, sanNotes);
  const rebates      = clampVal('Rebates', num(input.rebates), 0, 500000, sanNotes);
  const moneyFactor  = clampVal('Money factor', num(input.moneyFactor), 0, 0.05, sanNotes);
  const termMonths   = clampVal('Term months', num(input.termMonths), 1, 120, sanNotes);
  const taxRate      = clampVal('Tax rate', num(input.taxRate), 0, 0.3, sanNotes);
  const monthlyQuoted = input.monthlyQuoted != null
    ? clampVal('Quoted monthly', num(input.monthlyQuoted), 0, 100000, sanNotes)
    : null;

  const residualRaw = input.residualValue != null
    ? num(input.residualValue)
    : clampVal('Residual percent', num(input.residualPercent), 0, 1, sanNotes) * msrp;
  const residualValue = clampVal('Residual value', residualRaw, 0, 2000000, sanNotes);

  const fees = {
    acquisition: clampVal('Acquisition fee', num(input.fees && input.fees.acquisition), 0, 100000, sanNotes),
    disposition: clampVal('Disposition fee', num(input.fees && input.fees.disposition), 0, 100000, sanNotes),
    doc:         clampVal('Doc fee', num(input.fees && input.fees.doc), 0, 100000, sanNotes),
    other:       clampVal('Other fees', num(input.fees && input.fees.other), 0, 100000, sanNotes),
  };

  const adjustedCapCost = sellingPrice - downPayment - rebates;
  const apr = moneyFactor * 2400;

  const monthlyDepreciation = termMonths > 0 ? (adjustedCapCost - residualValue) / termMonths : 0;
  const monthlyRentCharge   = (adjustedCapCost + residualValue) * moneyFactor;
  const baseMonthly         = monthlyDepreciation + monthlyRentCharge;
  const monthlyWithTax      = baseMonthly * (1 + taxRate);

  const totalOfPayments = monthlyWithTax * termMonths;
  const upfrontFees     = fees.acquisition + fees.doc + fees.other;
  const totalLeaseCost  = downPayment + totalOfPayments + upfrontFees + fees.disposition;
  const paymentPctOfMsrp = msrp > 0 ? (baseMonthly / msrp) * 100 : null;

  const flags = [];
  const hasRate = moneyFactor > 0;
  flags.push(`Money factor ${moneyFactor} is about ${apr.toFixed(2)}% APR (${aprNote(apr)}).`);
  if (paymentPctOfMsrp != null) {
    flags.push(paymentPctOfMsrp <= 1
      ? `Base payment is ${paymentPctOfMsrp.toFixed(2)}% of MSRP, beating the 1% rule of thumb.`
      : `Base payment is ${paymentPctOfMsrp.toFixed(2)}% of MSRP, above the 1% rule of thumb.`);
  }
  for (const k of ['acquisition', 'disposition', 'doc']) {
    if (fees[k] > FEE_BENCHMARKS[k].high) {
      flags.push(`${k} fee of $${fees[k]} is above the typical $${FEE_BENCHMARKS[k].low}-$${FEE_BENCHMARKS[k].high} range.`);
    }
  }
  if (fees.other > 0) flags.push(`There is $${fees.other} in other/add-on fees worth questioning.`);
  if (monthlyQuoted != null) {
    const diff = monthlyQuoted - monthlyWithTax;
    if (Math.abs(diff) >= 5) {
      flags.push(diff > 0
        ? `Quoted payment $${monthlyQuoted} is about $${diff.toFixed(2)} higher than the math predicts, so something extra is baked in.`
        : `Quoted payment $${monthlyQuoted} is about $${(-diff).toFixed(2)} lower than predicted, so double check the inputs.`);
    } else {
      flags.push(`Quoted payment $${monthlyQuoted} matches the computed payment, so the numbers line up.`);
    }
  }
  sanNotes.forEach(n => flags.push(n));

  let score = 0;
  if (!hasRate) {
    flags.push('No money factor was provided, so the financing cost is unknown. This sheet may be hiding the rate, and the APR shown as 0 percent is not real. Ask the dealer for the money factor before trusting this deal.');
  } else if (apr <= 3) score += 2;
  else if (apr <= 6) score += 1;
  else if (apr > 9) score -= 1;
  if (paymentPctOfMsrp != null) { if (paymentPctOfMsrp <= 1) score += 1; else if (paymentPctOfMsrp > 1.5) score -= 1; }
  const feeOverages = ['acquisition','disposition','doc'].filter(k => fees[k] > FEE_BENCHMARKS[k].high).length;
  if (feeOverages >= 1) score -= 1;
  const verdict = score >= 2 ? 'good' : score >= 0 ? 'fair' : 'poor';

  const r2 = (x) => x == null ? null : Math.round(x * 100) / 100;
  return {
    apr: r2(apr), rateKnown: hasRate, adjustedCapCost: r2(adjustedCapCost), residualValue: r2(residualValue),
    monthlyDepreciation: r2(monthlyDepreciation), monthlyRentCharge: r2(monthlyRentCharge),
    baseMonthly: r2(baseMonthly), monthlyWithTax: r2(monthlyWithTax),
    totalOfPayments: r2(totalOfPayments), totalLeaseCost: r2(totalLeaseCost),
    paymentPctOfMsrp: r2(paymentPctOfMsrp), feeBenchmarks: FEE_BENCHMARKS,
    flags, verdict, verdictScore: score,
  };
}

functions.http('computeLeaseMetrics', (req, res) => {
  try {
    const input = req.body || {};
    const v = validateLease(input);
    if (!v.ok) return res.status(400).json({ error: v.error });
    return res.status(200).json(computeLease(input));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'computation failed' });
  }
});

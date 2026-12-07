// Paid plans that can be bought through Razorpay checkout.
//
// create-order prices an order from this table, and razorpay-webhook grants a
// plan only when the paid order matches an entry here exactly: same plan, same
// amount, same currency. Keeping one copy is what makes that check meaningful.
//
// Only Starter is self-serve. Enterprise (id 'pro') and the legacy 'agency'
// plan are sold by quote and set by hand, so they are deliberately absent:
// no order for them can be created, and no payment can grant them.

export type PaidPlan = {
  name: string
  amount: number    // smallest currency unit: paise
  currency: 'INR'
  days: number      // how long one payment keeps the plan active
}

export const PAID_PLANS: Record<string, PaidPlan> = {
  starter: { name: 'Starter', amount: 99900, currency: 'INR', days: 31 },
}

// Self-serve checkout is off unless SELF_SERVE_CHECKOUT=on. The site has sold
// paid plans by quote since 4 Oct 2026, so with the default nothing changes for
// customers; it only stops orders being created by calling the API directly.
export function selfServeCheckoutEnabled(): boolean {
  return (Deno.env.get('SELF_SERVE_CHECKOUT') || '').toLowerCase() === 'on'
}

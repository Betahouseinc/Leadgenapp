// Razorpay webhook — update plan after successful payment
//
// What it trusts, and why:
//   - The event body, only once its HMAC signature checks out.
//   - The plan and user from the ORDER's notes, fetched from Razorpay. Those
//     were set by create-order on the server. The payment's own notes are
//     ignored: Razorpay checkout lets the browser attach notes to a payment, so
//     a buyer could pay for one plan and label the payment as another.
//   - The plan only when the amount and currency paid match that plan's price
//     in _shared/plans.ts exactly.
// Each payment is applied once (the payments table's primary key), and a paid
// plan lasts PAID_PLANS[plan].days from payment, extended if one is running.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { corsHeaders, json } from '../_shared/pipeline.ts'
import { PAID_PLANS } from '../_shared/plans.ts'

const DAY_MS = 24 * 60 * 60 * 1000

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
}

// Constant-time comparison, so the signature cannot be guessed byte by byte.
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const webhookSecret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET') || ''
  const rpKeyId       = Deno.env.get('RAZORPAY_KEY_ID') || ''
  const rpKeySecret   = Deno.env.get('RAZORPAY_KEY_SECRET') || ''

  // An unset secret must never mean "accept anything": an HMAC keyed with the
  // empty string is one anyone can compute.
  if (!webhookSecret || !rpKeyId || !rpKeySecret) {
    console.error('razorpay-webhook: secrets not configured')
    return json({ error: 'not configured' }, 503)
  }

  try {
    const body = await req.text()
    const signature = req.headers.get('x-razorpay-signature') || ''
    if (!sameString(await hmacHex(webhookSecret, body), signature)) {
      return new Response('Invalid signature', { status: 400 })
    }

    const event = JSON.parse(body)
    console.log('Razorpay event:', event.event)
    if (event.event !== 'payment.captured') return json({ ok: true })

    const payment = event.payload?.payment?.entity
    if (!payment?.id || !payment.order_id || payment.status !== 'captured') {
      console.error('payment.captured without a captured payment on an order', payment?.id)
      return json({ ok: true })
    }

    // --- The order, from Razorpay, not from the event ----------------------
    const orderRes = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(payment.order_id)}`, {
      headers: { Authorization: `Basic ${btoa(`${rpKeyId}:${rpKeySecret}`)}` },
    })
    if (!orderRes.ok) {
      // Transient on Razorpay's side: a 5xx makes Razorpay redeliver later.
      console.error('Order fetch failed', orderRes.status, (await orderRes.text()).slice(0, 300))
      return json({ error: 'order fetch failed' }, 502)
    }
    const order = await orderRes.json()

    const userId = order.notes?.user_id
    const planId = order.notes?.plan_id
    const plan = planId ? PAID_PLANS[planId] : undefined

    const matches = Boolean(userId) && Boolean(plan)
      && order.amount === plan!.amount && order.currency === plan!.currency
      && payment.amount === plan!.amount && payment.currency === plan!.currency

    if (!matches) {
      // Not retryable: the money arrived but does not buy what the order says.
      // Logged in full so it can be refunded or applied by hand.
      console.error('Payment does not match a self-serve plan', JSON.stringify({
        payment_id: payment.id, order_id: order.id, plan_id: planId, user_id: userId,
        order_amount: order.amount, order_currency: order.currency,
        paid_amount: payment.amount, paid_currency: payment.currency,
      }))
      return json({ ok: true })
    }

    const db = createClient(
      Deno.env.get('SUPABASE_URL') || '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
    )

    // --- Expiry: extend a running plan of the same kind, else start now ----
    const { data: profile, error: profileErr } = await db
      .from('profiles').select('id, plan_id, plan_expires_at').eq('id', userId).maybeSingle()
    if (profileErr) {
      console.error('Profile read error', profileErr)
      return json({ error: 'profile read failed' }, 500)
    }
    if (!profile) {
      console.error('Payment for a user with no profile', payment.id, userId)
      return json({ ok: true })
    }

    const now = Date.now()
    const running = profile.plan_id === planId && profile.plan_expires_at
      ? new Date(profile.plan_expires_at).getTime() : 0
    const expiresAt = new Date(Math.max(now, running) + plan!.days * DAY_MS).toISOString()

    // --- Apply once ---------------------------------------------------------
    const { data: inserted, error: insertErr } = await db
      .from('payments')
      .upsert({
        payment_id: payment.id, order_id: order.id, user_id: userId, plan_id: planId,
        amount: payment.amount, currency: payment.currency, expires_at: expiresAt,
      }, { onConflict: 'payment_id', ignoreDuplicates: true })
      .select('payment_id')

    if (insertErr) {
      console.error('Payment record error', insertErr)
      return json({ error: 'payment record failed' }, 500)
    }
    if (!inserted || inserted.length === 0) {
      console.log('Payment already applied', payment.id)
      return json({ ok: true })
    }

    const { error: updateErr } = await db
      .from('profiles')
      .update({
        plan_id: planId,
        plan_expires_at: expiresAt,
        leads_used: 0,
        stripe_subscription_id: payment.id, // reusing field for RP payment ID
      })
      .eq('id', userId)

    if (updateErr) {
      // Undo the record so Razorpay's redelivery can apply it.
      console.error('Profile update error', updateErr)
      await db.from('payments').delete().eq('payment_id', payment.id)
      return json({ error: 'profile update failed' }, 500)
    }

    console.log(`Updated user ${userId} to plan ${planId} until ${expiresAt}`)
    return json({ ok: true })
  } catch (err) {
    console.error(err)
    return json({ error: 'webhook failed' }, 500)
  }
})

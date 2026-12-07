// Razorpay — create order
//
// The order's notes (user_id, plan_id) are set here, on the server, and are what
// razorpay-webhook trusts. Checkout can attach its own notes to the payment, so
// the webhook never reads the payment's notes.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { corsHeaders, json } from '../_shared/pipeline.ts'
import { PAID_PLANS, selfServeCheckoutEnabled } from '../_shared/plans.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    if (!selfServeCheckoutEnabled()) {
      return json({ error: 'Paid plans are sold by quote. Please contact us for pricing.' }, 403)
    }

    const { plan_id } = await req.json()
    const plan = PAID_PLANS[plan_id]
    if (!plan) return json({ error: 'Invalid plan' }, 400)

    const rpKeyId     = Deno.env.get('RAZORPAY_KEY_ID') || ''
    const rpKeySecret = Deno.env.get('RAZORPAY_KEY_SECRET') || ''
    if (!rpKeyId || !rpKeySecret) return json({ error: 'Checkout is not configured' }, 503)

    const authHeader = req.headers.get('Authorization') || ''
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') || '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
    )
    const { data: { user } } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''))
    if (!user) return json({ error: 'Unauthorized' }, 401)

    const credentials = btoa(`${rpKeyId}:${rpKeySecret}`)
    const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: plan.amount,
        currency: plan.currency,
        // Razorpay caps receipt at 40 characters.
        receipt: `${plan_id}_${Date.now()}`.slice(0, 40),
        notes: { user_id: user.id, plan_id },
      }),
    })

    if (!orderRes.ok) {
      console.error('Razorpay order error', orderRes.status, (await orderRes.text()).slice(0, 300))
      return json({ error: 'Could not start checkout. Please try again.' }, 502)
    }
    const order = await orderRes.json()

    return json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      plan_name: plan.name,
      key_id: rpKeyId,
      user_email: user.email,
    })
  } catch (err) {
    console.error(err)
    return json({ error: 'Could not start checkout. Please try again.' }, 500)
  }
})

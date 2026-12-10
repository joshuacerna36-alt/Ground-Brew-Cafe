const originalFetch = globalThis.fetch
let checkoutNumber = 0

globalThis.fetch = async (input, options) => {
  const url = String(input)
  if (process.env.MOCK_MAYA_CHECKOUT === '1' && url.startsWith('https://maya.test/checkout/v1/checkouts')) {
    checkoutNumber += 1
    return new Response(JSON.stringify({
      checkoutId: `mock-checkout-${checkoutNumber}`,
      redirectUrl: `https://maya.test/checkout/${checkoutNumber}`
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }
  return originalFetch(input, options)
}

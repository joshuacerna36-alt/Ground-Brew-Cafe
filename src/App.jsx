import React, { useEffect, useState } from 'react'
import HeroSection from './components/HeroSection'
import AdminDashboard from './components/AdminDashboard'
import StaffDashboard from './components/StaffDashboard'
import { apiFetch, onAuthChange } from './api'

const getRoute = () => window.location.hash.replace(/^#\/?/, '') || window.location.pathname

const isStaticSite = () => window.location.hostname.endsWith('github.io')
  || !['localhost', '127.0.0.1'].includes(window.location.hostname)

function MayaPaymentResult() {
  const [payment, setPayment] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const path = window.location.pathname.replace(/\/$/, '')
  const route = path.endsWith('/maya/success')
    ? 'success'
    : path.endsWith('/maya/failure')
      ? 'failure'
      : 'cancel'
  const params = new URLSearchParams(window.location.search)
  const orderId = params.get('orderId')
  const paymentId = params.get('paymentId')

  useEffect(() => {
    if (route !== 'success' || !orderId) {
      setBusy(false)
      return
    }
    apiFetch(`/api/orders/${encodeURIComponent(orderId)}/maya/status${paymentId ? `?paymentId=${encodeURIComponent(paymentId)}` : ''}`)
      .then(async (response) => {
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || 'Could not verify this payment.')
        setPayment(result)
      })
      .catch((error) => setError(error.message || 'Could not verify this payment.'))
      .finally(() => setBusy(false))
  }, [route, orderId, paymentId])

  const retryPayment = async () => {
    if (!orderId) return
    setBusy(true)
    setError('')
    try {
      const response = await apiFetch(`/api/orders/${encodeURIComponent(orderId)}/maya/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not retry Maya checkout.')
      if (!result.mayaCheckout?.redirectUrl) throw new Error('Maya did not return a checkout URL.')
      window.location.assign(result.mayaCheckout.redirectUrl)
    } catch (error) {
      setError(error.message || 'Could not retry Maya checkout.')
      setBusy(false)
    }
  }

  const title = route === 'success'
    ? (busy ? 'Checking payment...' : payment?.paymentStatus === 'PAID' ? 'Payment confirmed' : 'Payment processing')
    : route === 'failure'
      ? 'Payment unsuccessful'
      : 'Payment cancelled'

  return (
    <main className="mayaResultPage">
      <section className="mayaResultCard" role="status" aria-live="polite">
        <p className="mayaResultEyebrow">Grounded Brew Café</p>
        <h1>{title}</h1>
        {orderId && <p>Order reference: <strong>{orderId}</strong></p>}
        {route === 'success' && payment && (
          <>
            <p>Checkout reference: <strong>{payment.requestReferenceNumber}</strong></p>
            <p>Payment status: <strong>{payment.paymentStatus}</strong></p>
          </>
        )}
        {error && <p className="mayaResultError" role="alert">{error}</p>}
        {(route === 'failure' || route === 'cancel') && (
          <button type="button" onClick={retryPayment} disabled={busy || !orderId}>
            {busy ? 'Preparing checkout...' : 'Retry Maya payment'}
          </button>
        )}
        {route === 'success' && (
          <button type="button" onClick={() => { window.location.href = '/' }} disabled={busy}>
            Return to Grounded Brew Café
          </button>
        )}
        {route === 'cancel' && (
          <button type="button" onClick={() => { window.location.href = '/'; window.location.hash = 'customer' }}>
            Return to checkout
          </button>
        )}
      </section>
    </main>
  )
}

function App() {
  // undefined = still checking, null = signed out, object = signed in
  const [authUser, setAuthUser] = useState(undefined)
  const [route, setRoute] = useState(getRoute)
  const pathname = window.location.pathname
  useEffect(() => {
    const updateRoute = () => setRoute(getRoute())
    window.addEventListener('hashchange', updateRoute)
    return () => window.removeEventListener('hashchange', updateRoute)
  }, [])

  // Keep in step with sign-ins and sign-outs that happen in the login dialog or dashboards.
  useEffect(() => onAuthChange((user) => setAuthUser(user)), [])

  useEffect(() => {
    let active = true
    apiFetch('/api/auth/me')
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Could not check session')))
      .then(({ user }) => {
        if (!active) return
        setAuthUser(user)
        const atSiteRoot = pathname === '/' || pathname === import.meta.env.BASE_URL
        if (atSiteRoot && !window.location.hash) {
          if (user?.role === 'admin') window.location.replace('#admin')
          if (user?.role === 'staff') window.location.replace('#staff')
          if (user?.role === 'customer') window.location.replace('#customer')
        }
      })
      .catch(() => {
        if (active) setAuthUser((current) => current === undefined ? null : current)
      })
    return () => { active = false }
  }, [pathname])

  if (pathname.includes('/maya/') || route.startsWith('maya/')) {
    return <MayaPaymentResult />
  }

  if (authUser === undefined) return null

  if (route === 'admin' || pathname === '/admin' || pathname.endsWith('/admin')) {
    if (authUser?.role !== 'admin') return <HeroSection />
    return <AdminDashboard user={authUser} />
  }

  if (route === 'staff' || pathname === '/staff' || pathname.endsWith('/staff')) {
    if (!['admin', 'staff'].includes(authUser?.role)) return <HeroSection />
    return <StaffDashboard user={authUser} />
  }

  return (
    <div>
      <HeroSection customerDashboard={
        authUser?.role === 'customer'
        || route === 'customer'
        || route === 'dashboard'
      } />
    </div>
  )
}

export default App

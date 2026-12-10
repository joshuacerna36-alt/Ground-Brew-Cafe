import React, { useCallback, useEffect, useMemo, useState } from 'react'
import styles from './StaffDashboard.module.css'
import { getCatalogItem, getMenuOverrides, orderCatalog, saveMenuOverride } from '../menuCatalog.js'
import { apiFetch } from '../api'

const currency = (cents) => new Intl.NumberFormat('en-PH', {
  style: 'currency',
  currency: 'PHP'
}).format(cents / 100)

const dateTime = (value) => new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Manila'
}).format(new Date(value))

const nextStatuses = {
  received: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'],
  preparing: [],
  ready: ['completed', 'cancelled'],
  out_for_delivery: ['completed', 'cancelled'],
  completed: [],
  cancelled: []
}

const statusLabels = {
  received: 'New',
  confirmed: 'Confirmed',
  preparing: 'Preparing',
  ready: 'Ready for pickup',
  out_for_delivery: 'Out for delivery',
  completed: 'Completed',
  cancelled: 'Cancelled'
}

const getNextStatuses = (order) => {
  if (order.status === 'preparing') {
    return [order.fulfillment === 'delivery' ? 'out_for_delivery' : 'ready', 'cancelled']
  }
  return nextStatuses[order.status] || []
}

function StaffDashboard({ user, section = 'Orders', embedded = false, searchTerm = '' }) {
  const [orders, setOrders] = useState([])
  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [paymentFilter, setPaymentFilter] = useState('all')
  const [menuOverrides, setMenuOverrides] = useState(getMenuOverrides)
  const [passwordDrafts, setPasswordDrafts] = useState({})
  const [passwordMessages, setPasswordMessages] = useState({})

  const updateCatalogItem = (id, changes) => {
    saveMenuOverride(id, changes)
    setMenuOverrides(getMenuOverrides())
  }

  const loadDashboard = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const manageUsers = ['Users', 'Accounts', 'Access roles'].includes(section)
      const manageOrders = ['Orders', 'Payments'].includes(section) || !embedded
      if (manageOrders) {
        const orderResponse = await apiFetch('/api/staff/orders')
        const orderResult = await orderResponse.json()
        if (!orderResponse.ok) throw new Error(orderResult.error || 'Could not load orders.')
        setOrders(orderResult.orders)
      } else {
        setOrders([])
      }
      if (user.role === 'admin' && (manageUsers || !embedded)) {
        const usersResponse = await apiFetch('/api/staff/users')
        const usersResult = await usersResponse.json()
        if (!usersResponse.ok) throw new Error(usersResult.error || 'Could not load accounts.')
        setUsers(usersResult.users)
      } else {
        setUsers([])
      }
    } catch (loadError) {
      setError(loadError.message || 'Could not load the staff dashboard.')
    } finally {
      setLoading(false)
    }
  }, [user.role, section, embedded])

  useEffect(() => {
    loadDashboard()
  }, [loadDashboard])

  const updateOrder = async (order, changes) => {
    setBusyId(order.id)
    setError('')
    try {
      const response = await apiFetch(`/api/staff/orders/${encodeURIComponent(order.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes)
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not update this order.')
      await loadDashboard()
    } catch (updateError) {
      setError(updateError.message || 'Could not update this order.')
    } finally {
      setBusyId('')
    }
  }

  const reviewOrderRequest = async (order, request, status) => {
    if (status === 'approved' && request.type === 'cancellation'
      && !window.confirm(`Approve cancellation for ${order.orderNumber}? This will mark the order cancelled.`)) return
    if (status === 'completed' && request.type === 'refund'
      && !window.confirm(`Confirm the refund for ${order.orderNumber} has actually been processed?`)) return

    setBusyId(order.id)
    setError('')
    try {
      const response = await apiFetch(
        `/api/staff/orders/${encodeURIComponent(order.id)}/requests/${encodeURIComponent(request.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        }
      )
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not update this order request.')
      await loadDashboard()
    } catch (reviewError) {
      setError(reviewError.message || 'Could not update this order request.')
    } finally {
      setBusyId('')
    }
  }

  const printStaffReceipt = (order) => {
    if (!['admin', 'staff'].includes(user.role)) {
      setError('Only staff and administrators can print order receipts.')
      return
    }

    const receipt = Array.from(document.querySelectorAll('[data-order-receipt]'))
      .find((element) => element.dataset.orderReceipt === order.id)
    if (!receipt) {
      setError('Could not prepare this order receipt. Please refresh the dashboard and try again.')
      return
    }

    const cleanup = () => {
      receipt.removeAttribute('data-printing-receipt')
      document.body.classList.remove('printing-order-receipt')
      window.removeEventListener('afterprint', cleanup)
    }
    receipt.setAttribute('data-printing-receipt', 'true')
    document.body.classList.add('printing-order-receipt')
    window.addEventListener('afterprint', cleanup)
    window.print()
  }

  const updateAccount = async (account, changes) => {
    setBusyId(account.id)
    setError('')
    try {
      const response = await apiFetch(`/api/staff/users/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes)
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not update account access.')
      setUsers((current) => current.map((item) => item.id === result.user.id ? result.user : item))
    } catch (updateError) {
      setError(updateError.message || 'Could not update this account.')
      await loadDashboard()
    } finally {
      setBusyId('')
    }
  }

  const deleteAccount = async (account) => {
    if (!window.confirm(`Delete ${account.display_name}'s account? Their saved contact details will be removed, while order records will remain.`)) return
    setBusyId(account.id)
    setError('')
    try {
      const response = await apiFetch(`/api/staff/users/${encodeURIComponent(account.id)}`, { method: 'DELETE' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not delete this account.')
      await loadDashboard()
    } catch (deleteError) {
      setError(deleteError.message || 'Could not delete this account.')
      await loadDashboard()
    } finally {
      setBusyId('')
    }
  }

  const updatePasswordDraft = (accountId, field, value) => {
    setPasswordDrafts((current) => ({
      ...current,
      [accountId]: { ...current[accountId], [field]: value }
    }))
    setPasswordMessages((current) => ({ ...current, [accountId]: '' }))
  }

  const resetAccountPassword = async (event, account) => {
    event.preventDefault()
    const draft = passwordDrafts[account.id] || {}
    if (draft.password !== draft.confirmation) {
      setPasswordMessages((current) => ({ ...current, [account.id]: 'The passwords do not match.' }))
      return
    }
    if ((draft.password || '').length < 8 || draft.password.length > 128) {
      setPasswordMessages((current) => ({ ...current, [account.id]: 'Use a password between 8 and 128 characters.' }))
      return
    }

    setBusyId(account.id)
    setError('')
    setPasswordMessages((current) => ({ ...current, [account.id]: '' }))
    try {
      const response = await apiFetch(`/api/staff/users/${encodeURIComponent(account.id)}/password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: draft.password })
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not reset this account password.')
      setUsers((current) => current.map((item) => item.id === account.id ? { ...item, password_protected: true } : item))
      setPasswordDrafts((current) => ({ ...current, [account.id]: { password: '', confirmation: '' } }))
      setPasswordMessages((current) => ({ ...current, [account.id]: result.message || 'Password updated.' }))
    } catch (resetError) {
      setError(resetError.message || 'Could not reset this account password.')
    } finally {
      setBusyId('')
    }
  }

  const showMenu = embedded && ['Menu catalog', 'Availability'].includes(section)
  const showOrders = !embedded || ['Orders', 'Payments'].includes(section)
  const showUsers = !embedded || ['Users', 'Accounts', 'Access roles'].includes(section)
  const showRoleControls = !embedded || section === 'Access roles'
  const showAccountControls = !embedded || section === 'Accounts'
  const visibleOrders = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    return orders.filter((order) => {
      const matchesPayment = section !== 'Payments' || paymentFilter === 'all' || order.paymentStatus === paymentFilter
      const matchesSearch = !query || [
        order.orderNumber,
        order.customerName,
        order.customerEmail,
        order.status,
        order.fulfillment,
        order.paymentStatus
      ].some((value) => String(value || '').toLowerCase().includes(query))
      return matchesPayment && matchesSearch
    })
  }, [orders, searchTerm, section, paymentFilter])
  const businessOrders = useMemo(() => orders.filter((order) => !order.isDemo), [orders])
  const visibleUsers = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    return users.filter((account) => !query || [account.display_name, account.email, account.role].some((value) => String(value || '').toLowerCase().includes(query)))
  }, [users, searchTerm])

  return (
    <main className={`${styles.page}${embedded ? ` ${styles.embedded}` : ''}`}>
      <header className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>Grounded Brew Café</p>
          <h1>{embedded ? section : 'Staff Dashboard'}</h1>
          <p>Welcome, {user.name}. {embedded ? 'Manage this administration module.' : 'Review scheduled orders and update their progress.'}</p>
        </div>
        <button type="button" className={styles.refresh} onClick={loadDashboard} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh dashboard'}
        </button>
      </header>

      {error && <p className={styles.error} role="alert">{error}</p>}
      {showOrders && (
        <>
        {orders.some((order) => order.isDemo) && (
          <p className={styles.demoTotalsNote}>Sample records are visible below but excluded from business totals; paid status is simulated.</p>
        )}
        <section className={styles.orderSummary} aria-label={section === 'Payments' ? 'Payment totals' : 'Order totals'}>
          {section === 'Payments' ? (
            <>
              <article><span>Payments confirmed</span><strong>{currency(businessOrders.filter((order) => order.paymentStatus === 'paid').reduce((sum, order) => sum + order.totalCents, 0))}</strong><small>{businessOrders.filter((order) => order.paymentStatus === 'paid').length} paid orders</small></article>
              <article><span>Pending payments</span><strong>{currency(businessOrders.filter((order) => order.paymentStatus === 'unpaid' && order.status !== 'cancelled').reduce((sum, order) => sum + order.totalCents, 0))}</strong><small>{businessOrders.filter((order) => order.paymentStatus === 'unpaid' && order.status !== 'cancelled').length} unpaid orders</small></article>
              <article><span>Refunded</span><strong>{currency(businessOrders.filter((order) => order.paymentStatus === 'refunded').reduce((sum, order) => sum + order.totalCents, 0))}</strong><small>{businessOrders.filter((order) => order.paymentStatus === 'refunded').length} refunded orders</small></article>
            </>
          ) : (
            <>
              <article><span>Orders</span><strong>{businessOrders.length}</strong><small>All statuses</small></article>
              <article><span>New / pending</span><strong>{businessOrders.filter((order) => order.status === 'received').length}</strong><small>Awaiting confirmation</small></article>
              <article><span>Confirmed / in progress</span><strong>{businessOrders.filter((order) => ['confirmed', 'preparing', 'ready', 'out_for_delivery'].includes(order.status)).length}</strong><small>Being fulfilled</small></article>
              <article><span>Order value</span><strong>{currency(businessOrders.filter((order) => order.status !== 'cancelled').reduce((sum, order) => sum + order.totalCents, 0))}</strong><small>Excludes cancelled orders</small></article>
            </>
          )}
        </section>
        </>
      )}
      {showMenu ? (
        <section className={styles.catalogAdmin} aria-label="Menu and inventory">
          <div className={styles.catalogAdminHeading}>
            <h2>{section === 'Availability' ? 'Availability' : 'Menu catalog'}</h2>
            <p>Current items and availability values from the café catalog.</p>
          </div>
          {[...orderCatalog.entries()].map(([id, original]) => {
            const item = getCatalogItem(id, original)
            return (
              <div className={styles.catalogItem} key={id}>
                {section === 'Menu catalog' ? (
                  <>
                    <label className={styles.catalogField}>
                      Item name
                      <input
                        defaultValue={item.name}
                        key={`${id}-${item.name}`}
                        onBlur={(event) => updateCatalogItem(id, { name: event.target.value.trim() })}
                      />
                    </label>
                    <label className={styles.catalogField}>
                      Price (PHP)
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        defaultValue={(item.priceCents / 100).toFixed(2)}
                        key={`${id}-${item.priceCents}`}
                        onBlur={(event) => updateCatalogItem(id, { priceCents: Math.round(Number(event.target.value) * 100) })}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <span><strong>{item.name}</strong><small>Catalog #{id}</small></span>
                    <span>{(item.priceCents / 100).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' })}</span>
                  </>
                )}
                <button
                  type="button"
                  className={item.soldOut ? styles.makeAvailable : styles.makeUnavailable}
                  onClick={() => updateCatalogItem(id, { soldOut: !item.soldOut })}
                  aria-label={`Mark ${item.name} ${item.soldOut ? 'available' : 'unavailable'}`}
                >
                  {item.soldOut ? 'Unavailable' : 'Available'}
                </button>
              </div>
            )
          })}
        </section>
      ) : showOrders && loading ? (
        <p className={styles.empty}>Loading dashboard…</p>
      ) : showOrders ? (
        <>
          {section === 'Payments' && (
            <nav className={styles.paymentFilters} aria-label="Filter payments">
              {[
                ['all', 'All payments'],
                ['unpaid', 'Pending'],
                ['paid', 'Confirmed / paid'],
                ['refunded', 'Refunded']
              ].map(([value, label]) => (
                <button key={value} type="button" className={paymentFilter === value ? styles.paymentFilterActive : ''} onClick={() => setPaymentFilter(value)}>
                  {label}
                </button>
              ))}
            </nav>
          )}
          {visibleOrders.length === 0 ? (
            <p className={styles.empty}>{searchTerm ? 'No orders match your search.' : section === 'Payments' && paymentFilter !== 'all' ? `No ${paymentFilter} payments.` : 'No orders have been placed yet.'}</p>
          ) : (
            <section className={styles.orderList} aria-label={section === 'Payments' ? 'Order payments' : 'Customer orders'}>
              {visibleOrders.map((order) => (
            <article className={styles.orderCard} key={order.id} data-order-receipt={order.id}>
              <div className="receipt-print-header">
                <h2>Grounded Brew Café</h2>
                <p>3 Limaria Building Maa Road, Davao City, Philippines</p>
                <p>(082) 298 5820 · groundedbrewcafe@gmail.com</p>
                <p>Order receipt · {order.orderNumber}</p>
                {order.isDemo && <p>SAMPLE ORDER — PAYMENT STATUS SIMULATED; NOT A REAL ORDER OR PAYMENT</p>}
                <p>Placed {dateTime(order.createdAt)}</p>
              </div>
              <div className={styles.orderTop}>
                <div>
                  <p className={styles.orderNumber}>
                    {order.orderNumber}
                    {order.isDemo && <span className={styles.demoBadge}>Sample · login enabled</span>}
                  </p>
                  <h2>{order.customerName} <span>· {order.fulfillment}</span></h2>
                  <p>{order.customerEmail} · {order.contactPhone}</p>
                </div>
                <span className={`${styles.status} ${styles[`status_${order.status}`]}`}>
                  {statusLabels[order.status] || order.status}
                </span>
              </div>

              <p className={styles.scheduled}>
                {order.fulfillment === 'pickup' ? 'Pickup' : 'Delivery'} scheduled: {dateTime(order.scheduledAt)}
              </p>
              {order.deliveryAddress && <p className={styles.address}>{order.deliveryAddress}</p>}
              <ul className={styles.items}>
                {order.items.map((item) => (
                  <li key={item.id}>
                    <span>{item.quantity} × {item.name}</span>
                    <span>{currency(item.lineTotalCents)}</span>
                  </li>
                ))}
              </ul>
              <div className={styles.amounts}>
                <p><span>Subtotal</span><span>{currency(order.subtotalCents)}</span></p>
                {order.fulfillment === 'delivery' && (
                  <p><span>Delivery ({(order.deliveryDistanceMeters / 1000).toFixed(1)} km)</span><span>{currency(order.deliveryFeeCents)}</span></p>
                )}
                <p className={styles.total}><span>Total</span><span>{currency(order.totalCents)}</span></p>
              </div>
              <p className={styles.payment}>
                Payment: {order.paymentMethod === 'maya' ? 'Maya' : order.paymentMethod === 'gcash' ? 'GCash online transfer' : 'Cash'} · {order.paymentStatus === 'paid' ? 'Confirmed / paid' : order.paymentStatus === 'unpaid' ? 'Pending' : 'Refunded'}
              </p>
              <div className="receipt-print-details">
                <p>Customer: {order.customerName}</p>
                <p>Scheduled: {dateTime(order.scheduledAt)}</p>
                <p>Contact phone: {order.contactPhone}</p>
                <p>Order status: {statusLabels[order.status] || order.status}</p>
                {order.deliveryAddress && <p>Delivery address: {order.deliveryAddress}</p>}
              </div>
              {order.isDemo && (
                <p className={styles.demoTotalsNote}>Sample record. Its paid status is simulated and excluded from business totals.</p>
              )}
              {(order.requests || []).length > 0 && (
                <section className={styles.requestList} data-receipt-controls="true" aria-label={`Customer requests for ${order.orderNumber}`}>
                  <h3>Customer requests</h3>
                  {order.requests.map((request) => (
                    <article className={styles.requestCard} key={request.id}>
                      <div className={styles.requestHeading}>
                        <strong>{request.type === 'cancellation' ? 'Cancellation' : 'Refund'} request</strong>
                        <span className={styles.requestStatus}>{request.status}</span>
                      </div>
                      {request.reason && <p>Customer reason: {request.reason}</p>}
                      {request.staffNote && <p>Staff note: {request.staffNote}</p>}
                      {request.status === 'pending' && (
                        <div className={styles.requestActions}>
                          <button
                            type="button"
                            className={styles.action}
                            onClick={() => reviewOrderRequest(order, request, 'approved')}
                            disabled={busyId === order.id}
                          >
                            Approve {request.type === 'cancellation' ? 'cancellation' : 'refund'}
                          </button>
                          <button
                            type="button"
                            className={styles.cancel}
                            onClick={() => reviewOrderRequest(order, request, 'denied')}
                            disabled={busyId === order.id}
                          >
                            Decline request
                          </button>
                        </div>
                      )}
                      {request.type === 'refund' && request.status === 'approved' && (
                        <div className={styles.requestActions}>
                          <p>After processing the refund outside this site, confirm it here to update the payment record.</p>
                          <button
                            type="button"
                            className={styles.action}
                            onClick={() => reviewOrderRequest(order, request, 'completed')}
                            disabled={busyId === order.id}
                          >
                            Mark refund processed
                          </button>
                        </div>
                      )}
                    </article>
                  ))}
                </section>
              )}
              <div className={styles.actions} data-receipt-controls="true">
                {['admin', 'staff'].includes(user.role) && (
                  <button
                    type="button"
                    className={styles.action}
                    onClick={() => printStaffReceipt(order)}
                  >
                    Print / save receipt
                  </button>
                )}
                {!order.isDemo && getNextStatuses(order).map((status) => (
                  <button
                    type="button"
                    key={status}
                    className={status === 'cancelled' ? styles.cancel : styles.action}
                    onClick={() => updateOrder(order, { status })}
                    disabled={busyId === order.id}
                  >
                    {status === 'cancelled' ? 'Cancel order' : statusLabels[status]}
                  </button>
                ))}
                {!order.isDemo && order.paymentStatus === 'unpaid' && (
                  <button
                    type="button"
                    className={styles.action}
                    onClick={() => updateOrder(order, { paymentStatus: 'paid' })}
                    disabled={busyId === order.id}
                  >
                    Mark paid
                  </button>
                )}
                {!order.isDemo && order.paymentStatus === 'paid' && (
                  <button
                    type="button"
                    className={styles.cancel}
                    onClick={() => {
                      if (window.confirm(`Confirm the refund for ${order.orderNumber} has actually been processed?`)) {
                        updateOrder(order, { paymentStatus: 'refunded' })
                      }
                    }}
                    disabled={busyId === order.id}
                  >
                    Mark refunded
                  </button>
                )}
              </div>
            </article>
              ))}
            </section>
          )}
        </>
      ) : null}

      {user.role === 'admin' && showUsers && (
        <section className={styles.accounts}>
          <h2>{section === 'Access roles' ? 'Access roles' : section === 'Accounts' ? 'Accounts' : 'Customer and staff access'}</h2>
          <p>
            {section === 'Access roles'
              ? 'Assign Customer, Staff, or Admin access. Staff can manage orders; only administrators can manage accounts and access roles.'
              : section === 'Accounts'
                ? 'Manage sign-in and set a new password when needed. Existing passwords are never shown; new passwords are salted and hashed.'
                : 'Manage customer and staff roles and account access. Passwords and password hashes are never shown.'}
            {' '}Deleted accounts lose contact details while order records are retained.
          </p>
          {visibleUsers.length === 0 ? (
            <p className={styles.empty}>{searchTerm ? 'No accounts match your search.' : 'No customer accounts yet.'}</p>
          ) : (
            <div className={styles.accountList}>
              {visibleUsers.map((account) => (
                <div className={styles.accountRow} key={account.id}>
                  <span className={styles.accountIdentity}>
                    <strong>{account.display_name}</strong>
                    <small>{account.email}</small>
                    <small className={styles.accountRole}>{account.role === 'admin' ? 'Admin' : account.role === 'staff' ? 'Staff' : 'Customer'}</small>
                    {account.is_demo && <small className={styles.demoBadge}>Sample account · login enabled</small>}
                    <small className={account.password_protected ? styles.passwordProtected : styles.passwordNeedsAttention}>
                      {account.password_protected ? 'Password protected' : 'Password not set'}
                    </small>
                  </span>
                  <div className={styles.accountActions}>
                    {showRoleControls && (
                      <label className={styles.roleLabel}>
                        Access
                        <select
                          value={account.role}
                          onChange={(event) => updateAccount(account, { role: event.target.value })}
                          disabled={busyId === account.id || account.id === user.id}
                          aria-label={`Access for ${account.email}`}
                        >
                          <option value="customer">Customer</option>
                          <option value="staff">Staff</option>
                          <option value="admin">Admin</option>
                        </select>
                      </label>
                    )}
                    {showAccountControls && account.id !== user.id && (
                      <>
                        <form className={styles.passwordReset} onSubmit={(event) => resetAccountPassword(event, account)}>
                          <label>
                            New password
                            <input
                              type="password"
                              autoComplete="new-password"
                              minLength="8"
                              maxLength="128"
                              required
                              value={passwordDrafts[account.id]?.password || ''}
                              onChange={(event) => updatePasswordDraft(account.id, 'password', event.target.value)}
                              aria-label={`New password for ${account.email}`}
                            />
                          </label>
                          <label>
                            Confirm
                            <input
                              type="password"
                              autoComplete="new-password"
                              minLength="8"
                              maxLength="128"
                              required
                              value={passwordDrafts[account.id]?.confirmation || ''}
                              onChange={(event) => updatePasswordDraft(account.id, 'confirmation', event.target.value)}
                              aria-label={`Confirm new password for ${account.email}`}
                            />
                          </label>
                          <button type="submit" className={styles.accountButton} disabled={busyId === account.id}>
                            Set password
                          </button>
                        </form>
                        {passwordMessages[account.id] && <small className={styles.passwordMessage} role="status">{passwordMessages[account.id]}</small>}
                        <span className={account.account_status === 'active' ? styles.accountStatusActive : styles.accountStatusInactive}>
                          {account.account_status === 'active' ? 'Active' : 'Deactivated'}
                        </span>
                        <button
                          type="button"
                          className={styles.accountButton}
                          onClick={() => updateAccount(account, { active: account.account_status !== 'active' })}
                          disabled={busyId === account.id}
                        >
                          {account.account_status === 'active' ? 'Deactivate' : 'Reactivate'}
                        </button>
                        {account.role !== 'admin' && (
                          <button
                            type="button"
                            className={styles.deleteAccountButton}
                            onClick={() => deleteAccount(account)}
                            disabled={busyId === account.id}
                          >
                            Delete
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </main>
  )
}

export default StaffDashboard

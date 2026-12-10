# Maya Sandbox Hosted Checkout Integration

## Project Changes

The integration uses the existing Node.js server and SQLite database. Maya credentials are server-only environment variables. The React checkout now exposes `Pay with Maya (Sandbox)` when sandbox keys are configured.

### Updated Files

- `server.js`: Maya API calls, sandbox configuration, payment records, payment status verification, and webhook endpoint.
- `src/components/HeroSection.jsx`: Pay with Maya checkout selection and hosted-checkout redirect.
- `src/App.jsx`: Success, failure, and cancellation result pages.
- `src/styles/index.css`: Result-page styling.
- `src/localApi.js`: Static/demo fallback rejects Maya because browser-only storage cannot securely process payments.
- `.gitignore`: Ignores `.env`.
- `README.md`: Environment and deployment summary.

### New Files

- `.env.example`: Placeholder-only Maya environment variables.
- `.env`: Local sandbox environment values (ignored by Git).
- `MAYA-INTEGRATION-GUIDE.md`: This guide.

## Environment Variables

```dotenv
MAYA_PUBLIC_KEY=pk-your-sandbox-public-key
MAYA_SECRET_KEY=sk-your-sandbox-secret-key
MAYA_BASE_URL=https://pg-sandbox.paymaya.com
MAYA_WEBHOOK_SECRET=
APP_BASE_URL=http://127.0.0.1:5173
```

- `MAYA_PUBLIC_KEY` authenticates checkout creation with HTTP Basic authentication.
- `MAYA_SECRET_KEY` authenticates payment retrieval and must never reach browser code.
- `MAYA_BASE_URL` must remain the sandbox base URL.
- `MAYA_WEBHOOK_SECRET` is reserved for a documented webhook signing mechanism. Do not send it to the frontend.
- `APP_BASE_URL` is optional locally. Set it to the public HTTPS site URL in production.

Never commit `.env`, live credentials, or real customer card information.

## Database Records

The `maya_payments` table stores:

- order ID
- Maya checkout ID
- Maya payment ID
- request reference number
- amount in PHP cents
- currency
- payment method
- PENDING/PAID/FAILED/CANCELLED/EXPIRED status
- transaction date
- created/updated timestamps

The `maya_payment_events` table records processed webhook payload hashes to prevent duplicate event processing.

## Installation

Requirements:

- Node.js 22.13 or newer
- A persistent SQLite volume in production
- Maya sandbox credentials
- HTTPS and a public webhook URL for deployed testing

Install dependencies:

```powershell
npm install
```

Copy the example environment file and fill in local sandbox values:

```powershell
Copy-Item .env.example .env
```

## Running

Development:

```powershell
npm run dev
```

Open `http://127.0.0.1:5173`, register or sign in as a customer, add items, open Checkout, and select `Pay with Maya (Sandbox)`.

Production build:

```powershell
npm run build
npm start
```

Set `DATABASE_PATH` to persistent storage before starting production.

## Backend Routes

- `POST /api/orders`: Creates a server-priced order and, for Maya, creates a hosted checkout.
- `POST /api/orders/:orderId/maya/checkout`: Retries or recreates a Maya checkout for the same order.
- `GET /api/orders/:orderId/maya/status`: Retrieves the stored payment and verifies it with Maya using the secret key.
- `POST /api/payments/maya/webhook`: Receives Maya notifications, retrieves the authoritative payment, verifies amount/currency/reference, and updates SQLite idempotently.

The frontend never sends or validates the final amount. The server recalculates every order from `src/menuCatalog.js` and the database delivery quote.

## Webhook Configuration

Configure Maya sandbox webhooks to use:

```text
https://your-public-domain.example/api/payments/maya/webhook
```

Relevant events should include payment success, failure, expiration, and cancellation. Maya webhook delivery must use a publicly reachable HTTPS server.

Webhook handling:

1. Acknowledge the request with HTTP 200.
2. Match checkout/payment/reference data to `maya_payments`.
3. Retrieve the payment using the Maya secret key.
4. Confirm payment ID, request reference, PHP currency, and exact amount.
5. Update SQLite only after server-side verification.
6. Ignore repeated payload hashes.

A success redirect is not proof of payment. The success page calls the status endpoint, which performs server-side retrieval and verification before displaying PAID.

## Sandbox Testing

Official Maya test credentials and cards are documented at:

<https://developers.maya.ph/reference/sandbox-credentials-and-cards>

Test:

1. Successful card/e-wallet payment.
2. Failed or insufficient-funds payment.
3. Cancelled hosted checkout.
4. Expired checkout.
5. Missing or invalid Maya keys.
6. Invalid order or payment ID.
7. Duplicate webhook delivery.
8. Customer revisiting success with no payment ID.
9. Frontend order amount manipulation.
10. Network interruption while Maya is unreachable.

Do not use real card or wallet credentials. If public sandbox keys are shared, Maya sandbox state may contain activity from other users.

## Security and Deployment

- Serve the application and webhook endpoint over HTTPS.
- Keep `.env` out of source control and logs.
- Restrict `CORS_ALLOWED_ORIGIN` to the deployed frontend origin.
- Set a persistent `DATABASE_PATH`.
- Use a reverse proxy for TLS and request size limits.
- Do not mark an order paid from a redirect or webhook payload alone.
- Rotate credentials if they are exposed.
- Back up SQLite consistently.

GitHub Pages cannot run checkout creation or webhooks. For production payment processing, deploy `server.js` to a Node.js host and configure `VITE_API_BASE_URL` to that server. Static/browser mode must remain demo-only and reject Maya checkout.

## Troubleshooting

- `Maya sandbox is not configured`: Set `MAYA_PUBLIC_KEY` and `MAYA_SECRET_KEY` in `.env`.
- `Could not contact Maya`: Check `MAYA_BASE_URL`, outbound HTTPS access, and credentials.
- `Incomplete checkout session`: The Maya response did not include `checkoutId` and `redirectUrl`; inspect Maya API logs without logging secrets.
- `Payment status remains PENDING`: Complete the sandbox payment or wait for the webhook, then revisit status or inspect `maya_payments`.
- `Transaction amount does not match`: The server rejected an amount mismatch; verify the order total and server product/delivery quote.
- Success page shows processing: A redirect alone has not been confirmed by the payment retrieval API or webhook.
- Webhook returns 200 but stays unpaid: Check server logs and verify the webhook sends a payment ID or checkout/request reference that matches SQLite.

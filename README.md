# Grounded Brew Café

## Run locally

Use Node.js 22.13 or newer:

```powershell
npm install
npm run dev
```

The site opens at `http://127.0.0.1:5173`. To open it from a phone on the same Wi-Fi, start the server with `npm run dev -- --host 0.0.0.0`, then use the computer's local network IP and port.

Website pictures are stored together in `public/images/`.

## Create the first administrator

Administrator accounts are provisioned securely at server startup. Set these environment variables on the server before starting it:

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "use-a-unique-password-of-at-least-12-characters"
$env:ADMIN_NAME = "Café Administrator"
npm run dev
```

The password is hashed before it is stored. Do not put real credentials in source control. Registration does not send or confirm email; customers can use any valid email-shaped address as their login name. Administrators can promote accounts to staff, deactivate/reactivate accounts, or delete accounts from the dashboard. Deactivation immediately revokes active sessions. Deletion removes the account's login and contact details while retaining anonymized order records.

The SQLite database is stored in `data/accounts.sqlite` by default. Set `DATABASE_PATH` to a persistent volume path in production and back up that file (including a consistent SQLite backup) regularly. The database is deliberately excluded from Git; pushing source code does not upload or back up user accounts or orders. No storage can be promised "forever" without durable hosting and backups.

The server-backed customer dashboard lets a signed-in customer upload or remove a profile photo. Images are cropped and resized in the browser and saved with the account. The admin Overview and Analytics pages summarize order revenue, unpaid balance, paid orders, active customers, and pickup/delivery mix from the latest order and account records; they do not represent a bank balance or external venue data.

Administrators can edit their own name, sign-in email, and profile photo from **My profile** in the admin dashboard. Email changes apply to the next sign-in.

## GitHub Pages

The `Deploy café site to GitHub Pages` workflow builds the Vite app and deploys the generated `dist` folder whenever changes are pushed to `main`. In the repository's **Settings → Pages**, select **GitHub Actions** as the build and deployment source. The Vite base path is configured for this project repository.

GitHub Pages hosts only static files, so it cannot run `server.js`. To keep the site fully usable there, the app includes a built-in **browser account service** (`src/localApi.js`). When no Node.js server is reachable, login, registration, checkout, My Orders, and the staff/admin dashboards all run inside the visitor's browser and store their data in that browser's `localStorage`. The Pages workflow sets `VITE_API_MODE=local` to enable this.

Built-in logins on the GitHub Pages site:

| Account | Email | Password |
| --- | --- | --- |
| Administrator | `admin@groundedbrew.local` | `GroundedBrew123!` |
| Demo customer | `test@grounded.com` | `123456` |

Anyone can also use **Register** to create their own customer account and log in with it later on the same browser. In the admin dashboard, **Users → Accounts** lets the administrator promote accounts to staff, deactivate/reactivate them, or delete them.

Things to know about this browser-only mode:

- Accounts and orders are saved per browser/device. They are **not shared** between devices, so an order placed on a customer's phone will not appear in an admin's browser on another computer.
- Everything in a static site's JavaScript is visible to visitors, including the built-in admin password above. Treat it as a public demo login only; never use it for a real shared server or sensitive data. To change the browser demo login, set `VITE_ADMIN_EMAIL` and `VITE_ADMIN_PASSWORD` in the workflow's build `env`.
- Delivery quotes and GCash are unavailable (pickup + cash only), exactly as when the Node server has no Google Maps key.

For real, shared accounts and orders, deploy `server.js` to a Node.js host with a persistent disk/volume, set `DATABASE_PATH` to that volume and `CORS_ALLOWED_ORIGIN` to your GitHub Pages URL on that server, then in the workflow replace `VITE_API_MODE: local` with `VITE_API_BASE_URL: https://your-server.example.com`. The site then uses the real server automatically. GitHub Pages alone cannot provide a shared SQLite database: browser-mode data stays in each visitor's local storage and is not transferred by deploying or pushing the site.

## Orders, delivery, and payments

- Pickup scheduling is available in 30-minute slots from 9:00 AM to 8:30 PM, Asia/Manila time. Orders must be scheduled at least 30 minutes ahead and within 14 days.
- Delivery quotes use Google Routes road distance. Configure `CAFE_ADDRESS` and a server-side `GOOGLE_MAPS_API_KEY` to enable delivery checkout. Restrict the key to the Routes API and server IP. Until both are configured, checkout accepts pickup orders and explains that delivery quotes are unavailable.
- Delivery defaults to ₱100 for the first 5 km, then ₱100 per additional kilometer. Override with `DELIVERY_BASE_PHP`, `DELIVERY_INCLUDED_KM`, and `DELIVERY_PER_KM_PHP`.
- Cash is available by default for pickup/delivery. GCash is intentionally unavailable in checkout until a GCash-capable merchant gateway is configured to create a unique order payment and verify the exact amount. A static QR cannot automatically confirm the amount, so the supplied QR is not presented as verified online checkout. Do not mark an online payment paid without checking the actual gateway transaction.
- PayPal/card checkout is not enabled. No card details are collected by this site.

Orders are priced from the server-side product catalog, stored in SQLite, and visible only to the ordering customer and authenticated staff/admin accounts. The admin/staff dashboard lets staff update order progress and payment status.

Customers can view their own itemized order details and submit cancellation requests for active orders from **My Orders**. Staff review requests in the Orders or Payments dashboard; approving a cancellation marks the order cancelled. Staff/admin users can print or save order receipts from that dashboard using the browser's print dialog. Refunds, when applicable, must be processed manually by staff through the payment provider or applicable payment method before the order record is updated. These records are also available in browser-only mode and remain local to that browser.

## Production

Build and start the Node server with `npm start`. Keep the account database on persistent storage, use HTTPS at the deployment edge, and provide the environment variables required for the admin account and any enabled payment or delivery services.

For sample accounts on Render, set `SEED_DEMO_DATA=true` and `DEMO_ACCOUNT_SECRET` in the service's **Environment** settings. Use a private secret of at least 32 characters and keep the same value locally and on Render. The seed creates 10 login-enabled sample customer accounts with stable `sample-customer-01@example.invalid` through `sample-customer-10@example.invalid` emails. In local development, startup writes their unique passwords to `.sample-account-credentials.txt`, which is ignored by Git; do not share or commit that file. The same credentials work on Render only when its `DEMO_ACCOUNT_SECRET` matches the local value.

Each sample account receives 5–10 future pickup orders, with 5–10 randomly selected menu items per order and both paid/unpaid sample statuses. The Orders, Payments, Accounts, and customer order-history pages mark them as sample data; paid statuses are simulated, and sample accounts/orders stay excluded from business totals and staff order actions. In Admin Overview, choose **Sample preview** to view sample metrics; **Business** keeps real business metrics separate. These are test records, not genuine customer orders or transactions. The seed runs once per database. Render's free filesystem is temporary, so account/order changes may be lost when the service is replaced or redeployed; set a persistent `DATABASE_PATH` volume if you later use a plan that supports persistent disks. Seeding is disabled by default.

For Maya sandbox Hosted Checkout, copy `.env.example` to `.env`, configure the sandbox keys and `APP_BASE_URL`, and deploy over HTTPS. See [MAYA-INTEGRATION-GUIDE.md](MAYA-INTEGRATION-GUIDE.md) for routes, webhook setup, testing, and security requirements. GitHub Pages cannot process Maya securely because it cannot run the server or store shared payment state.



## Shipper trial reminders

The backend checks hourly for reminders at 15 and 25 elapsed days from `trialStart`, while the subscription is still trialing. Existing trials are included. After downtime, only the latest due milestone is sent. Trials ending before a milestone do not receive that reminder. Stripe is checked before delivery and canceled subscriptions are skipped. The email uses the upcoming invoice amount (including current discounts/taxes) and the Stripe trial end date in UTC; the estimate may change if billing details change.

Long-running Node deployments start the worker after MongoDB connects. Vercel uses the hourly cron in `vercel.json`; configure a strong `CRON_SECRET` in the deployment environment, and use a hosting plan that supports hourly cron. Other schedulers can call `GET /api/internal/trial-reminders` with `Authorization: Bearer <CRON_SECRET>`. Existing `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM`, and Stripe credentials are required.

MongoDB records successful milestones and uses a 15-minute claim to prevent concurrent workers from sending the same reminder. Failed sends retry on the next hourly run. SMTP cannot guarantee exactly-once delivery if the process crashes after SMTP accepts an email but before MongoDB records success. Unsupported multi-item/metered pricing is logged for investigation instead of emailing a guessed amount.

Trial cancellation schedules cancellation at the trial end, preserving remaining trial access and preventing automatic renewal. Validate cancellation and billing in Stripe test mode before production rollout. No live emails are sent by the automated tests.

Run reminder tests with `node tests/trialReminders.test.js`.


## Help Center and editable articles

The existing Support Inbox continues to handle individual shipper/customer tickets, replies, and ticket status. A separate **Support → Help Articles** admin page manages reusable instructions. It uses the existing `support:list` permission, including its legacy `support:manage` grant. No automatic help posts are published.

1. Open **Support → Help Articles → New article** in the admin application.
2. Enter a title, category and step-by-step instructions. Use categories such as Getting Started, Shipments, Payments, Account Settings and Troubleshooting.
3. Optionally add HTTPS screenshot URLs or video/document resource links. This release links existing resources; it does not upload files. Linked private files require their own access restrictions.
4. Select visibility: **Public** for everyone, **Logged-in customers and shippers** for active authenticated accounts, or **Staff only** for support admins in the admin application.
5. Save as **Draft** while preparing an article. Select **Published** and save when ready. Return it to Draft to remove it from reader access.

Readers access `/help` from the bottom-left Help popup, the support ticket page, or website/footer links. Public browsing requires no login. Search, categories and pagination are available. Both list and direct article requests enforce publication and visibility on the backend; draft/staff/private article bodies are never returned to unauthorized readers.

Deploy the backend, admin application and customer/shipper frontend together. MongoDB creates the HelpArticle collection on the first save; no seed or migration is required. Run policy and route checks with `node tests/helpArticles.test.js`. The tests use an isolated data adapter and do not edit live tickets or publish articles.


## Admin notification filters and email preferences

**Notifications → All Notifications** supports literal text search, recipient role, read/unread, exact event/type, customer name/email/ID, and inclusive UTC date ranges. Event/type choices come from existing records. Customer searches match up to 100 customer accounts; use an exact email or ID for precision. Pagination runs on the server. Filtered results no longer overwrite the header's global summary or automatically mark notifications read. The explicit read action only marks the current admin's own selected notifications.

**Account → Settings → My notification email preferences** stores choices on the authenticated admin's account. Available groups are customer signups, shipper signups, completed deliveries, shipment activity, quotes, payments, support, chat, newsletter and other activity. These groups control events emitted by the system; selecting a category does not create new event sources. Completed delivery now emits an admin alert after successful OTP verification and completion. Signup emails use the same recipient rules as other admin alerts.

Email opt-outs leave in-app records intact; the existing global in-app and email switches remain authoritative. Password-reset/OTP email paths are unchanged. Missing preferences retain existing delivery defaults. Where a shared address previously replaced account inboxes, existing admins keep that routing until saving personal preferences explicitly opts their account inbox into personal delivery. A shared inbox has independent category preferences and an enable switch. If its address belongs to an active admin account, that account's personal preferences take precedence, avoiding duplicate email and opt-out bypass. Clear the shared address to stop shared copies.

Deploy the backend and admin application together. No data backfill is required. Existing notifications remain filterable, but customer matching depends on the customer identity recorded with the event. Run `node tests/adminNotificationPreferences.test.js`; tests use isolated adapters and never send live email or execute real payouts.
# Background jobs

Email OTP/password-reset delivery and trial reminders support a separate BullMQ worker. Keep the API and worker pointed at the same Redis instance and use the same 32-byte encryption key:

```env
EMAIL_DELIVERY_MODE=queue
JOBS_REDIS_URL=redis://:password@host:6379/1
JOBS_PAYLOAD_KEY=<base64 output of: openssl rand -base64 32>
OTP_WORKER_CONCURRENCY=10
EMAIL_WORKER_CONCURRENCY=10
```

Run the API and worker as separate processes (`npm start` and `npm run worker`). The worker owns trial-reminder scheduling in queue mode. If queue mode is disabled, email remains inline for local development.


## Shipper offer contract uploads

The optional shipper contract attached to an offer is limited to 18 MB so the complete multipart request stays below Vercel's 20 MiB request-body ceiling. On Vercel, enable Fluid Compute, use Performance (4 GB) function memory on an eligible Pro/Enterprise plan, set `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` for the deployment environment, and redeploy. Without that Vercel setting, the platform rejects requests over its default 4.5 MB limit before Express can return the app's detailed validation message. The frontend translates a 413 response into a clear size-limit message and suggests compressing the PDF.

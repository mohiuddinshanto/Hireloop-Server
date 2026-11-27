# HireLoop Backend

The HireLoop backend is an Express API for job listings, companies, applications, subscriptions, and image uploads. It uses MongoDB for application data and reads Better Auth users and sessions from the configured auth database.

## Requirements

- Node.js 20 or newer
- npm
- A reachable MongoDB deployment

## Run locally

From this directory:

```bash
npm install
```

Copy `.env.example` to `.env` and set at least `MONGODB_URI`. Set `CLIENT_URL` to the frontend origin, then start the API:

```bash
npm start
```

The API listens on [http://localhost:5000](http://localhost:5000) by default. Check that it is running with:

```text
GET http://localhost:5000/
```

The health endpoint returns `{ "message": "HireLoop API is running" }`.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB connection string. The database user needs access to the application and auth databases. |
| `APP_DB_NAME` | No | Database for jobs, companies, applications, plans, subscriptions, and Stripe event records. Defaults to `Hireloop_db`. |
| `AUTH_DB_NAME` | No | Database containing Better Auth `user` and `session` collections. Defaults to `APP_DB_NAME`, then `Hireloop_db`. It must match the frontend's `AUTH_DB_NAME`. |
| `PORT` | No | Local HTTP port. Defaults to `5000`; hosting platforms may provide this automatically. |
| `CLIENT_URL` | No | Allowed frontend origin for credentialed CORS requests. Defaults to `http://localhost:3000`. Set the deployed frontend origin in production, without a trailing slash. |
| `STRIPE_SECRET_KEY` | For webhooks | Stripe secret key used to verify and process Stripe events. |
| `STRIPE_WEBHOOK_SECRET` | For webhooks | Signing secret for the configured Stripe webhook endpoint. |
| `IMGBB_API_KEY` | For image uploads | ImgBB API key used by the authenticated upload endpoint. |

Keep `.env` private and never commit real credentials. For MongoDB Atlas, confirm the deployment environment can reach the cluster and that the database user's credentials and permissions are correct.

## API overview

All application routes are under `/api`.

- `GET /` — health check
- `/api/jobs` — browse and manage job listings
- `/api/companies` and `/api/public/companies` — company management and public company listings
- `/api/applications` — submit and manage job applications
- `/api/plans` and `/api/subscriptions` — plan lookup and subscription status
- `POST /api/upload` — authenticated image upload proxy
- `POST /api/stripe/webhook` — Stripe webhook receiver

Most private endpoints require `Authorization: Bearer <session-token>`. The token is a Better Auth session token. Role-based permissions are enforced by the API.

Stripe webhooks must be sent to `/api/stripe/webhook` with Stripe's signature header and the unmodified request body. Configure the Stripe endpoint's signing secret as `STRIPE_WEBHOOK_SECRET`.

## Deploy to Vercel

The included `vercel.json` configures this directory as a Node.js serverless deployment. Import the repository into Vercel and set **Root Directory** to `hireloop-server`. Add the required environment variables in Vercel's Environment Variables settings and redeploy.

Set `CLIENT_URL` to the deployed frontend origin. Set the frontend's `NEXT_PUBLIC_BASE_URL` to this backend's deployed URL. Both applications must use the same MongoDB cluster and matching `AUTH_DB_NAME` so that API session validation can find Better Auth sessions.

## Related project

The Next.js website and authentication routes are in [`../hireloop_client`](../hireloop_client/README.md).

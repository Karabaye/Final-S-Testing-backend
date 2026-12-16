# Isaiah IT Support: backend

The server of the IT Support Issues and Resolution Management System: a REST API under `/api`
and live updates over Socket.IO, for the React website in `../frontend`. It follows the SRS v1.0
and the Testing Plan. Decisions, the requirement map and the API list are in
[docs/BACKEND_PLAN.md](docs/BACKEND_PLAN.md).

## Requirements

- Node.js 22 or newer.
- **MongoDB Atlas.** It is the only database of the application. There is no local database and no fallback: without a valid Atlas `MONGODB_URI` the server does not start, and it names the cause.
  - Every Atlas cluster is a replica set (the free M0 tier included), so the transactions work.

## Getting started

```bash
cd backend
npm install
cp .env.example .env        # then put your Atlas connection string in MONGODB_URI
npm run setup               # in Atlas: service categories, settings and the first Admin account
npm run dev                 # http://localhost:5001, restarts when a file changes
```

The website runs separately: `cd ../frontend && npm run dev`, at http://localhost:5173. Vite
forwards `/api` and `/socket.io` to the backend.

### MongoDB Atlas

1. In Atlas, under **Database Access**, create a database user with read and write access.
2. Under **Network Access**, allow the IP address of the computer or server that runs the backend.
3. In `.env`, set the connection string, with the user's name and password in it (never commit `.env`):

   ```
   MONGODB_URI=mongodb+srv://<db_username>:<db_password>@<cluster>.mongodb.net/isaiah_it_support?retryWrites=true&w=majority&compressors=zlib
   ```

   - Percent-encode `@ : / ? #` in the password (for example `@` becomes `%40`).
   - If the string names no database, `isaiah_it_support` is used rather than the driver's default `test`.
   - The log shows only the host names, never the user name or the password.
   - A local address (`localhost`, `127.0.0.1`) or any host outside `*.mongodb.net` is refused.
4. Run `npm run setup` in a terminal. It shows the Atlas host it writes to, adds the 6 service categories and the settings when they are missing, and asks for the first Admin's details. It never changes, replaces or deletes existing records.

When Atlas cannot be reached, the server does not start. It says why: a wrong password, this computer's IP address missing from Network Access, or no internet. When Atlas goes down while the server runs, requests answer 503 "service not available" until it comes back.

The official `mongodb` driver comes with Mongoose, so you don't need to install it separately.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the server and restart it when a file changes |
| `npm start` | Start the server |
| `npm run setup` | Prepare the Atlas database: the 6 service categories, the settings and the first Admin. The Admin comes from `SETUP_ADMIN_*` in `.env`, or you type the details in. It only adds what is missing. |
| `npm test` | All unit and API tests |
| `npm run test:unit` / `npm run test:api` | One group of tests |
| `npm run test:coverage` | The tests, with a coverage summary |

## Configuration

Settings come from environment variables, or from `backend/.env` (see `.env.example`). The most
important ones:

| Key | Meaning |
|---|---|
| `MONGODB_URI` | **Required.** The MongoDB Atlas connection string (the only database) |
| `APP_URL` | The website's address. Only this origin, plus `ALLOWED_ORIGINS`, may change data. |
| `JWT_SECRET` | The session signing key, 32 characters or more. **Required in production.** In development it is created once in `.secrets/jwt-dev.key`. |
| `EMAIL_MODE` | Default: `log` in development, which logs only the recipient and the subject. `smtp` sends real email (`SMTP_*`) and is **required in production**; without `SMTP_HOST`, or with the example password, the server refuses to start. For Gmail, see the example in `.env.example` (an App Password, not the Gmail password). `memory` is for tests. |
| `DEV_FIELDS` | Development boxes on the website (sign-in code, reset link, temporary password). Always off in production. |
| `UPLOAD_DIR` | Where uploaded files are kept, outside the web root |
| `SLA_SWEEP_SECONDS` | How often SLA deadlines are checked (0 switches it off) |
| `LOG_LEVEL` | Default `info`: startup, emails, and every warning and error, including failed (5xx), rate-limited (429) and slow (2 s+) requests. `debug` also logs one line per request. `warn` and `error` show less. |

Never commit `.env` or `.secrets/`; both are in `.gitignore`.

## How the code is organised

```
src/
  server.js           starts HTTP, Socket.IO and the SLA check
  app.js              Express: security headers, origin check, JSON limits, routes, errors
  config/             env.js (settings, production checks), db.js (connection, transactions)
  middleware/         auth (session cookie, roles), security (origin, rate limits), errors
  routes/             auth, people, tickets, workspace: thin HTTP layer that calls services
  services/           the rules of the system, one file per area:
                      auth, tokens, accountRequests, users, tickets, assignment, sla,
                      classification/ (keyword engine), chat, notifications, trustCenter,
                      knowledgeBase, dashboards, reports (PDF and Excel), files, fileAccess,
                      administration (categories, SLA and priority rules, settings, audit log),
                      email, audit
  models/             Mongoose schemas: accounts, tickets, system
  realtime/hub.js     Socket.IO rooms (user, role, chat), presence, typing
  jobs/slaSweep.js    marks tickets At Risk or Breached and sends the alerts
  seed/               setup.js (first use), reference.js (the 6 service categories)
tests/
  unit/               rules without a database: SLA, classification, assignment, validation, configuration
  api/                the real server and a throwaway database, through HTTP and Socket.IO
```

Sessions use two httpOnly, SameSite=Strict cookies:

- a short-lived access token;
- a refresh token that is rotated on every use. Reusing an old refresh token ends that whole chain of sessions.

Every request reloads the account, so a suspended account, a changed role or a password change takes effect at once.

## Tests

The tests never use Atlas or any real data:

- Each test file starts its own temporary MongoDB in memory (`mongodb-memory-server`). It is a
  one-node replica set on a random port, with a temporary folder, and it is stopped at the end, so
  nothing is kept.
- The tests do not read `.env`, so they never get the Atlas connection string.
- In test mode the configuration refuses any Atlas address, and the database name must start with
  `isaiah_it_support_test_`.

The first run downloads a MongoDB binary once (it is cached in `node_modules/.cache`). To use a
MongoDB binary that is already installed, set `MONGOMS_SYSTEM_BINARY` to the path of `mongod`.

```bash
npm test
```

## Status

- **Implemented and tested.** Each area of the plan has API tests: authentication and sessions, account requests, users, tickets and their workflow, assignment, SLA, chat and notifications, the Trust Center, the Knowledge Base, administration, reports and export, files, and database-outage handling.
- **Pending.** The subscription module (decision C1 in the plan) is waiting for a decision.

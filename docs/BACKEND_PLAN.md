# Backend plan: Isaiah IT Support (AI-Powered IT Support Issues and Resolution Management System)

Status of this document: **plan before implementation** (Define and Plan stages). The build follows
it; changes made during the build are noted in section 9.

Sources reviewed:

| Source | What it is | How it is used |
| --- | --- | --- |
| `Testing_Plan_Niyoyita_Isaie_26140.pdf` (24 Nov 2026) | Test plan: 40 unit (UT), 96 functional (FT), 16 integration (IT), 17 system (ST) and 10 regression (RG) tests, with expected results written before execution | **Primary reference**: every expected result is a backend acceptance criterion |
| `SRS_26140.pdf`, SRS v1.0 (4 Nov 2026) | 58 functional requirements REQ-1.1 to REQ-11.4 in 11 modules, non-functional requirements, business rules | The requirement each test traces to |
| `Testing_Report_Niyoyita_Isaie_26140.pdf` | Results of the plan on the earlier build (Braxo Hub, `Desktop/Final_year_Project`) | Defects DEF-01 to DEF-23 and discrepancies DSC-01 to DSC-12 the new backend must not repeat |
| `frontend/src/api/*.js` and `frontend/README.md` | The contract of the new website: function names, parameters, results, error shape | The API must give these results so the pages work unchanged |

## 1. Analysis of the Testing Plan

1. **What it tested.** The plan was executed against an earlier build (Node.js/Express, MongoDB 7.0.14
   replica set `rs0`, Socket.IO, Nodemailer, PDFKit/ExcelJS, `node --test`). That build is
   multi-company, while SRS v1.0 is single-company; the report lists 12 discrepancies (DSC-01 to DSC-12)
   and asks the supervisor to choose: change the SRS, or change the code to match SRS v1.0.
2. **The new website follows SRS v1.0**: one company, Visitor account requests approved by an Admin
   with an emailed temporary password and a forced change at first sign-in, four roles with the Admin
   role, Manager limited to technicians. The new backend therefore implements **SRS v1.0 and the
   plan's expected results**, which settles DSC-01 to DSC-12 in favour of the SRS.
3. **Expected results that fix the earlier defects** are treated as requirements:

   | Defect in the earlier build | Requirement for the new backend | Plan tests |
   | --- | --- | --- |
   | DEF-01 flagged technician still auto-assigned | Only technicians with safety status Normal are chosen | UT-34, FT-5.4-01, IT-09 |
   | DEF-02 resolve/close accepted in any status | A ticket state machine on the server; wrong status gives 409 | UT-35, FT-3.7-03 |
   | DEF-03 forced password change only on the website | The API refuses every call except "change temporary password", "session" and "sign out" until it is changed | FT-1.6-02 |
   | DEF-04 / DEF-05 priority change and escalation request without a reason | A reason is required (400) | FT-3.3-02, FT-3.5-02 |
   | DEF-06 user edit refused for a phone with spaces | Phone numbers are normalised before checking | FT-1.4-01 |
   | DEF-07 database outage reported as an expired session | A database outage answers 503 `SERVICE_UNAVAILABLE`, never 401 | ST-14 |
   | DEF-08 script text stored raw | HTML tags and scripts are removed from text on input | FT-11.4-02, ST-08 |
   | DEF-09 a file of exactly 10 MB refused | Limits are inclusive: 10 MB accepted, 10 MB + 1 byte refused | UT-40, FT-3.1-04 |
   | DEF-10 upload rejections answered with 500 | Refused files answer 400 (type) or 413 (size) with a message | UT-40 |
   | DEF-11 technician not told about reassignment/unassignment | The previous technician is notified | FT-3.4-04 |
   | DEF-12 technician without a password still auto-assigned | A technician who has never signed in is not chosen automatically | IT-05 |
   | DEF-13 customer page not updated live | Every ticket change is pushed by Socket.IO | IT-07 |
   | SRS 2.7 / DEF: rejection email fails | The rejection email is sent | FT-1.3-02, FT-6.5-02 |
   | PD-05 sign-in code had no per-code attempt counter | Each sign-in code allows 5 tries, stored on the server | UT-17, FT-1.5-03 |

4. **Boundaries the tests use** (they become exact rules in code): sign-in code 6 digits,
   10 minutes, 5 tries, single use, resend after 60 s (UT-20, UT-21); passwords 8+ characters with
   upper, lower, digit and special (UT-37); attachments 10 MB inclusive, profile photo 2 MB inclusive
   (UT-40, FT-1.7-02); SLA At Risk below 4 h 00 min, exactly 4 h 00 min is On Track (UT-06, UT-07);
   no SLA rule means 72 h (UT-02); 11th failed sign-in within 15 minutes is limited (FT-11.4-01);
   access token 15 minutes, renewed silently (FT-11.4-03, IT-03).
5. **Levels the backend must make testable**: unit tests on pure services (SLA, codes, passwords,
   classification, assignment, state machine, file rules, safety flagging); API tests against a
   separate test database on the `rs0` replica set; integration tests for email, uploads, Socket.IO,
   the SLA sweep and transactions; end-to-end browser tests of the integrated system.

## 2. Backend requirements extracted

Legend for **Build decision**: *Build* = implemented in this phase; *Build (SRS limit)* = implemented
with the limitation the SRS states; *Pending* = needs a decision (section 3).

| Module | Requirement | What the backend must do | Plan tests | Build decision |
| --- | --- | --- | --- | --- |
| 1 Users | REQ-1.1 Account requests | Public endpoint: name, email, phone, company; validated; Admin notified | FT-1.1-01..03 | Build (without the subscription gate, see C1) |
| | REQ-1.2 Approval / rejection | Admin corrects and approves (End-User created, temporary password emailed) or rejects with a required reason (email sent) | FT-1.2-01..03 | Build |
| | REQ-1.3 Staff accounts | Admin creates Technician (skills), Manager, Admin; customers cannot self-register | FT-1.3-01..02 | Build |
| | REQ-1.4 User administration | Admin edits, suspends, deactivates, deletes, changes role, resets password; Manager views technicians only; only Admin changes an Admin | FT-1.4-01..03 | Build |
| | REQ-1.5 Sign-in | Email + password, then 6-digit emailed code; same message for unknown email and wrong password | FT-1.5-01..03, UT-20..22, IT-01, IT-02 | Build (role from the account, see C2) |
| | REQ-1.6 Passwords | Forgot/reset link (single use, time-limited), forced change at first sign-in, change any time | FT-1.6-01..04, UT-37 | Build |
| | REQ-1.7 Profile | Update name and phone; photo JPG/PNG/WEBP up to 2 MB, content checked | FT-1.7-01..02 | Build |
| 2 Subscription | REQ-2.1..2.4 | Plans with server prices, dev-only code verification and reissue, records for Admin | FT-2.1-01..FT-2.4-01, UT-11..19, UT-39 | **Pending (C1)**: no screens in the website |
| | REQ-2.5..2.7 | Not implemented / planned in the SRS | none | Out of scope (SRS 1.4) |
| 3 Tickets | REQ-3.1 Submission | Category, subject, description, urgency, attachments; event details for event categories | FT-3.1-01..04 | Build |
| | REQ-3.2 Classification | Keyword engine: category, priority, urgency score, estimated hours, checklist, suggested replies, related articles; technician re-runs it; engine selectable by setting, only keyword engine built | FT-3.2-01..02, UT-23..27, IT-04 | Build (SRS limit: keyword engine only) |
| | REQ-3.3 Prioritisation | Automatic priority; staff change it with a reason; deadline recalculated | FT-3.3-01..02 | Build |
| | REQ-3.4 Assignment | Automatic by skill and workload; staff assign, reassign, unassign, confirm; technician accepts or rejects | FT-3.4-01..04, UT-30..34 | Build |
| | REQ-3.5 Escalation | Technician requests with a reason; Manager/Admin approve or reject | FT-3.5-01..02, ST-02 | Build |
| | REQ-3.6 Tracking | Own / assigned / all lists with filters, unassigned queue, full history | FT-3.6-01 | Build |
| | REQ-3.7 Resolution | Resolve with notes; customer confirms (Closed) or reopens; staff close any ticket; wrong status refused | FT-3.7-01..04, UT-35 | Build |
| | REQ-3.8 Deletion / recovery | Customer deletes before assignment; staff delete with reason (people notified), restore, remove permanently (transaction) | FT-3.8-01..03, IT-10 | Build |
| 4 SLA | REQ-4.1 Rules | Hours per priority; 72 h without a rule | FT-4.1-01..02, UT-01..02 | Build (Admin only, see C5) |
| | REQ-4.2 Deadline | Deadline = created + hours; recalculated on priority change | FT-4.2-01, UT-03..04 | Build |
| | REQ-4.3 Monitoring | Background check: On Track / At Risk (< 4 h) / Breached; people alerted once | FT-4.3-01, UT-05..10, IT-08, ST-04 | Build |
| 5 Trust Center | REQ-5.1 Workload | Each technician's open tickets | FT-5.1-01 | Build |
| | REQ-5.2 Reporting | Customer reports the technician of own ticket: reasons, severity, evidence (required); chat and timeline snapshot | FT-5.2-01..02 | Build |
| | REQ-5.3 Investigation | Investigation, Warning Issued, Resolved, Rejected; only Admin applies Suspended | FT-5.3-01..02 | Build |
| | REQ-5.4 Flagging | High/Critical report: Normal to Flagged, then Under Review; not auto-assigned | FT-5.4-01, UT-38, IT-09 | Build |
| | REQ-5.5 Safety history | Reports, outcomes, safety status per technician | FT-5.5-01 | Build |
| | REQ-5.6 Suspended technicians' tickets | Open tickets flagged for reassignment | FT-5.6-01, ST-05 | Build |
| | REQ-5.7 Technician response | Backend accepts a response; no screen (SRS: Partial) | FT-5.7-01 | Build (SRS limit: API only) |
| 6 Communication | REQ-6.1 Ticket chat | Messages and files; own delete; Manager/Admin delete any | FT-6.1-01..02, IT-06 | Build |
| | REQ-6.2 Presence | Online and typing indicators | FT-6.2-01 | Build |
| | REQ-6.3 Notifications | Instant alerts; read, read all, delete | FT-6.3-01, IT-05 | Build |
| | REQ-6.4 Menu badges | Unread notifications, unassigned, new assignments, deleted, pending requests, escalations, unread messages | FT-6.4-01 | Build |
| | REQ-6.5 Email | Sign-in code, welcome with temporary password, reset link, admin reset, rejection; deliveries recorded; two retries on failure | FT-6.5-01..02, IT-02, IT-16 | Build |
| 7 Knowledge Base | REQ-7.1 Reading | Published only; view count | FT-7.1-01 | Build |
| | REQ-7.2 Authoring | Drafts with tags | FT-7.2-01 | Build (Admin only, see C5) |
| | REQ-7.3 Publishing | Publish, unpublish, delete | FT-7.3-01 | Build |
| 8 Dashboards | REQ-8.1..8.4 | Figures computed from the database for each role only | FT-8.1-01..FT-8.4-01, ST-13 | Build |
| 9 Reports | REQ-9.1..9.5 | Monthly, technician, SLA, user reports; PDF and Excel (.xlsx) export; Manager/Admin only | FT-9.1-01..FT-9.5-03, IT-12, ST-06 | Build |
| 10 Administration | REQ-10.1 Categories | Create, edit, delete (not when used) | FT-10.1-01 | Build (Admin only) |
| | REQ-10.2 Priority rules | Create, edit, switch, delete; **stored only** | FT-10.2-01, UT-28 | Build (SRS limit, see C3) |
| | REQ-10.3 Settings | Auto assignment and classification applied; others stored | FT-10.3-01..02, UT-29, IT-14 | Build (SRS limit, see C4) |
| | REQ-10.4 Audit logs | Important actions recorded; search by type, user, date | FT-10.4-01 | Build |
| | REQ-10.5 Global search | Tickets, users, articles within the user's access | FT-10.5-01 | Build (the website has a screen) |
| 11 Security | REQ-11.1 Navigation | Role pages (website) backed by the API | FT-11.1-01 | Build |
| | REQ-11.2 Server checks | Every endpoint checks the role (403) | FT-11.2-01, UT-36 | Build |
| | REQ-11.3 Data scoping | Own / assigned tickets; Manager sees technicians only; Admin-only changes to Admins | FT-11.3-01, ST-07 | Build |
| | REQ-11.4 Protections | Sign-in and code limits, input cleaning, query-injection protection, secure session renewal | FT-11.4-01..03, ST-08 | Build |
| Extension in the website | Team and direct chats (Messages inbox) | Technician with manager, Admin with staff | none in the plan | Build (keeps existing website functionality) |

## 3. Missing information, contradictions and decisions

| # | Issue | Decision taken for this build |
| --- | --- | --- |
| C1 | **Subscription module (REQ-2.1 to 2.4)** is in the SRS and has 9 functional and 10 unit tests, but the new website has no plan, code or subscription-records screens, and the SRS says it is Dev-only and unlocks nothing. FT-1.1-03 expects a request without a verified subscription to be refused. | **Pending, needs your decision.** Not built in this phase: account requests work without a subscription, as the website does now. The account-request service has one place where a subscription check can be added. |
| C2 | REQ-1.5 says sign-in uses an "account type"; the website (and DSC-02) decide the role on the server. | The role comes from the account. Choosing a role at sign-in adds no security and lets a user probe which roles an email has. |
| C3 | REQ-10.2 says priority rules are stored but never used; the earlier build applied them (DSC-10, UT-28). The website states they are not applied. | Stored only, as the SRS and the website say. |
| C4 | REQ-10.3: system name, support email, upload limit and session timeout are saved but not applied; maintenance mode is stored with no screen. | Stored, as the SRS says. The upload limit stays the fixed 10 MB the tests use. |
| C5 | The SRS says the old backend "also allows" Managers to edit SLA rules, categories and priority rules, and Managers/Technicians to write articles, while SRS 2.3 says the Manager has no SLA or KB screen and REQ-11.2 requires server-side checks. | The API allows only the roles that have the screen (Admin). Looser rules were a property of the earlier build, not a requirement. |
| C6 | REQ-1.2/6.5 record that the rejection email fails. | The email is sent (it is a defect, not a requirement). |
| C7 | Status "Waiting for User Info" (DEF-14) is not in the SRS or the website. | Not added. |
| C8 | Team and direct chats exist in the website but not in the SRS. | Supported, so no website function is lost. |
| C9 | "AI-powered": the SRS builds only the keyword engine; OpenAI, Gemini and Ollama are out of scope (SRS 1.4). | An engine interface with the keyword engine; `AI_ENGINE` set to another value falls back to it and logs a warning (UT-27). |
| C10 | No performance targets (SRS 5.1 TBD), no reset-link lifetime, no refresh-session lifetime. | Response times are measured only. Reset link 30 minutes (the website's text). Refresh session 7 days, renewed on use, configurable. |
| C11 | Email provider not specified. | SMTP settings in `.env`; in development without SMTP the email is logged and the website's development boxes show the code. |
| C12 | Unit test IDs name files of the earlier build (`ticketService.js`, `ruleEngine.js`, ...). | Equivalent units keep the same function names where possible (`calculateSlaDeadline`, `updateSlaStatuses`, `analyzeTicket`, `autoAssignTechnician`, `verifyCode`...) so the plan's unit tests can be re-targeted. |

## 4. Architecture

**Stack** (the plan's environment recorded a local MongoDB 7 replica set `rs0`; the application
now uses **MongoDB Atlas only**, see section 9): Node.js 22, Express 5, MongoDB Atlas with Mongoose, Socket.IO 4, Nodemailer, PDFKit, ExcelJS, bcrypt, JSON Web Tokens in httpOnly
cookies, Multer, Node's built-in test runner.

```
website (React, Vite :5173) --/api, /socket.io (proxy)--> backend (Express :5001) --> MongoDB Atlas
                                                             |-- Socket.IO hub (live updates)
                                                             |-- SLA sweep (every 5 minutes)
                                                             |-- email (SMTP, recorded deliveries)
                                                             '-- files on disk (uploads/, outside the web root)
```

Layers (each request goes down and back up; no layer skips one):

1. **Routes** (`src/routes`): URL, role check, input parsing; no business rules.
2. **Middleware** (`src/middleware`): authentication from the cookie, role checks, rate limits,
   origin check for changes (CSRF), uploads, input cleaning, error handler.
3. **Services** (`src/services`): all business rules (ticket state machine, assignment, SLA,
   classification, notifications, audit). Routes call services; services call models.
4. **Models** (`src/models`): Mongoose schemas with types, enums, required fields and indexes.
5. **Realtime** (`src/realtime`): Socket.IO server; authenticates with the same cookie; services
   publish events through it.
6. **Jobs** (`src/jobs`): the SLA sweep.

Key mechanisms:

- **Sessions**: after the code, two httpOnly, SameSite=Strict cookies: an access token (JWT, 15 min)
  and a refresh token (random, stored hashed, 7 days, rotated on every use; reuse of an old one
  ends every session of that user). Each request reloads the user, so a suspended, deactivated or
  deleted account loses access at once. `POST /api/auth/refresh` renews silently; the website retries
  the call once, then signs out (IT-03).
- **RBAC**: `requireRole(...)` on every route, plus record-level scoping inside services (own ticket,
  assigned ticket, technicians only for Managers, Admin-only changes to Admin accounts). A ticket the
  user may not see answers 404, so nobody can learn which ticket numbers exist.
- **Ticket state machine**: one table of allowed actions per status and role; the same table produces
  the `allowed` object the website shows as buttons. Any other action answers 409 `NOT_ALLOWED_NOW`.
- **Classification**: `classification/engine.js` chooses the engine; `keywordEngine.js` implements
  `analyzeTicket`. Results are stored on the ticket with the engine name and time.
- **Assignment**: `autoAssignTechnician`: active technicians with safety status Normal, a password
  set, and the required skill; lowest open workload first; none means the unassigned queue.
- **SLA**: `calculateSlaDeadline`, `computeSlaStatus` (used on every read, so lists are always
  current) and `updateSlaStatuses` (the sweep, which stores the status and sends each alert once).
- **Notifications**: one service writes the notification, pushes it to the user's socket room and
  refreshes the menu badges.
- **Email**: one service with templates; every delivery is recorded (`EmailDelivery`) with up to
  two retries; the reason for a failure is logged; the server keeps running (IT-16).
- **Files**: stored under random names outside the web root; type checked by extension and content
  (images by their signature; programs refused by content even when renamed); downloaded only through
  `GET /api/files/:id`, which checks that the user may see the ticket, message, report or photo.
- **Errors**: every failure answers `{ code, message, details? }` with a fitting status (400
  validation with `details.fields`, 401, 403, 404, 409, 413, 429, 503, 500). Unexpected errors are
  logged with a request id; the user gets a general message.
- **Input cleaning**: keys starting with `$` or containing `.` are rejected; strings are trimmed;
  HTML tags and script blocks are removed from free text; types are checked, so `{"$gt": ""}` in place
  of a string is a validation error.
- **Logging**: JSON lines with level, time, request id, method, path, status, duration, user id; never
  passwords, codes, tokens or cookies.
- **Configuration**: `.env` (not committed) validated at start; `.env.example` documents every key;
  the server refuses to start in production without secrets, and never returns `dev*` fields there.

## 5. Database design

MongoDB collections (Mongoose models). `ref` = reference by id. All have `createdAt`/`updatedAt`.

| Collection | Main fields | Constraints and indexes | Relations |
| --- | --- | --- | --- |
| `users` | fullName, email, passwordHash, phone, company, role (End-User, Technician, Manager, Admin), status (Active, Suspended, Deactivated), mustChangePassword, skills[], safetyStatus (Normal, Flagged, Under Review, Suspended), photo, passwordSetAt, sessionVersion | email unique (lower case); enums; skills only for technicians | photo -> files |
| `accountrequests` | number (AR-000001), fullName, email, phone, company, status (Pending, Approved, Rejected), reviewedAt, reviewedBy, rejectionReason, user | number unique; status index | reviewedBy, user -> users |
| `loginchallenges` | user, codeHash (SHA-256), expiresAt, resendAt, tries, issuedCount | TTL index on expiresAt (+1 h) | user -> users |
| `passwordresets` | user, tokenHash, expiresAt, usedAt | tokenHash unique; TTL | user -> users |
| `refreshsessions` | user, tokenHash, family, expiresAt, revokedAt, replacedAt, userAgent, ip | tokenHash unique; TTL | user -> users |
| `categories` | key (slug), name, skill, needsEventDetails | key unique; name unique (case-insensitive) | used by tickets, articles, rules |
| `tickets` | number (TK-000001), owner, category, subject, description, urgency, priority, status, technician, assignedBy, assignmentConfirmed, slaDeadline, slaStatus, slaAlerts, resolution, resolvedAt, classification{...}, event{...}, attachments[], flaggedForReassignment, timeline[{at, actor, action, detail}], deleted{at, by, byRole, reason} | number unique; indexes on owner, technician, status, deleted.at, createdAt | owner, technician -> users; category; attachments -> files |
| `messages` | conversation ("ticket:TK-..", "team:a:b", "direct:a:b"), ticket, sender, senderName, text, files[] | index (conversation, createdAt) | sender -> users; ticket; files |
| `conversationreads` | user, conversation, lastReadAt | unique (user, conversation) | user -> users |
| `notifications` | user, type, title, message, ticketNumber, isRead | index (user, isRead, createdAt) | user -> users |
| `files` | originalName, storedName, size, mimeType, kind (attachment, message, evidence, photo), uploadedBy, ticketNumber, conversation, report | storedName unique | uploadedBy -> users |
| `misconductreports` | number (RP-000001), owner, ticketNumber, technician, technicianName, reasons[], severity, description, evidence[], status, snapshot{messages, timeline}, history[], technicianResponse | number unique; indexes on technician, owner, status | owner, technician -> users; evidence -> files |
| `articles` | title, category, tags[], summary, body, published, views, author, authorName | text index on title, summary, tags | category; author -> users |
| `slarules` | priority, hours (1 to 2000) | priority unique | none |
| `priorityrules` | number (PR-1), keywords[], category, urgency, priority, active | number unique | category |
| `settings` | single document: autoAssignment, autoClassification, aiEngine, systemName, supportEmail, uploadLimitMb, sessionTimeoutMinutes, maintenanceMode | one document (key "system") | none |
| `auditlogs` | at, type, action, actor, actorName, actorRole, target, detail | indexes on at, type, actorName | actor -> users |
| `emaildeliveries` | to, template, subject, status (sent, failed), attempts, error, messageId | index on createdAt | none |
| `counters` | name, value | name unique | numbering of TK, AR, RP, PR |

Transactions (replica set) are used where several records must change together: approving a request
(user + request), permanent removal of a ticket (ticket, messages, notifications, files, reports keep
their snapshot), and role changes that move work.

## 6. API plan

Base path `/api`. JSON unless noted. "Roles" is checked on the server. Every website function in
`frontend/src/api` maps to one endpoint below; the function keeps its name and result.

| Area | Endpoint | Roles | Website function |
| --- | --- | --- | --- |
| Health | `GET /health` | public | none |
| Auth | `POST /auth/login` | public | `login` |
| | `POST /auth/verify-code`, `POST /auth/resend-code` | public (sign-in session) | `verifyCode`, `resendCode` |
| | `GET /auth/session`, `POST /auth/refresh`, `POST /auth/logout` | any | `getSession`, (client), `logout` |
| | `POST /auth/forgot-password`, `POST /auth/reset-password` | public | `forgotPassword`, `resetPassword` |
| | `POST /auth/change-temporary-password` | signed in with a temporary password | `changeTemporaryPassword` |
| Account requests | `POST /account-requests` | public | `submitAccountRequest` |
| | `GET /account-requests`, `GET/PATCH/DELETE /account-requests/:id`, `POST /account-requests/:id/approve`, `POST /account-requests/:id/reject` | Admin | `listAccountRequests` ... `deleteAccountRequest` |
| Profile | `GET/PATCH /profile`, `POST /profile/photo` (multipart), `POST /profile/password` | any | `getProfile`, `updateProfile`, `uploadPhoto`, `changePassword` |
| Users | `GET/POST /users`, `GET/PATCH/DELETE /users/:id`, `POST /users/:id/role`, `POST /users/:id/status`, `POST /users/:id/reset-password` | Admin | `listUsers` ... `resetUserPassword` |
| Technicians | `GET /technicians`, `GET /technicians/:id` | Manager, Admin | `listTechnicians`, `getTechnician` |
| Categories | `GET /categories` | any | `getCategories` |
| | `GET/POST /service-categories`, `PATCH/DELETE /service-categories/:id` | Admin | `listServiceCategories` ... |
| Customer tickets | `GET /my/tickets`, `GET /my/tickets/counts`, `GET /my/tickets/:number`, `POST /my/tickets` (multipart), `DELETE /my/tickets/:number`, `POST /my/tickets/:number/confirm`, `POST /my/tickets/:number/reopen` | End-User | `listTickets` ... `reopenTicket` |
| Staff tickets | `GET /tickets`, `GET /tickets/:number`, `POST /tickets/:number/{accept, reject, escalation-request, resolve, classification, assign, unassign, confirm-assignment, priority, escalation-decision, close}`, `DELETE /tickets/:number`, `GET /tickets/:number/technicians` | Technician (assigned), Manager, Admin | `listStaffTickets` ... `listAssignableTechnicians` |
| Deleted tickets | `GET /deleted-tickets`, `POST /deleted-tickets/:number/restore`, `DELETE /deleted-tickets/:number` | Manager, Admin | `listDeletedTickets`, `restoreTicket`, `removeTicketPermanently` |
| Ticket chat | `GET/POST /tickets/:number/messages`, `DELETE /tickets/:number/messages/:id`, `POST /tickets/:number/typing` | participants | `listMessages`, `sendMessage`, `deleteMessage`, `sendTyping` |
| Conversations | `GET /conversations`, `GET/POST /conversations/:id/messages`, `DELETE /conversations/:id/messages/:messageId`, `POST /conversations/:id/typing`, `POST /conversations/:id/read` | participants | `listConversations` ... `markConversationRead` |
| Notifications | `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/:id/read`, `POST /notifications/read-all`, `DELETE /notifications/:id` | any | notifications.js |
| Badges | `GET /menu-counts` | any | `getMenuCounts` |
| Dashboards | `GET /dashboards/technician`, `/manager`, `/admin` | that role (manager: Manager, Admin) | `get...Dashboard` |
| Search | `GET /search?q=` | Manager, Admin | `globalSearch` |
| Knowledge Base | `GET /articles`, `GET /articles/suggested`, `GET /articles/:id`, `POST /articles/:id/views` | End-User, Technician, Admin | articles.js |
| | `GET/POST /kb/articles`, `GET/PUT/DELETE /kb/articles/:id`, `POST /kb/articles/:id/publish`, `POST /kb/articles/:id/unpublish` | Admin | knowledgeBase.js |
| Trust Center | `GET /report-reasons`, `GET /my/reports`, `POST /my/tickets/:number/reports` (multipart) | End-User | reports.js |
| | `GET /misconduct-reports`, `GET /misconduct-reports/:id`, `POST /misconduct-reports/:id/status` | Manager, Admin | trustCenter.js |
| | `POST /misconduct-reports/:id/response` | Technician (own reports) | none (SRS REQ-5.7: no screen) |
| Administration | `GET /sla-rules`, `PUT /sla-rules/:priority`; `GET/POST /priority-rules`, `PATCH/DELETE /priority-rules/:id`; `GET/PATCH /settings` | Admin | administration.js |
| | `GET /audit-logs` | Manager, Admin | `listAuditLogs` |
| Reports | `GET /reports/:type`, `GET /reports/:type/export?format=pdf|excel` (file) | Manager, Admin | `getReport`, `exportReport` |
| Files | `GET /files/:id` | whoever may see the linked record | file links in the pages |

Live events (Socket.IO, cookie authentication, each user in the room `user:<id>`):
`ticket:changed {ticketNumber}`, `chat:message {conversation, message}`, `chat:deleted`,
`chat:presence {conversation, people}`, `chat:read {conversation}`, `inbox:changed`,
`notification:new {notification, count}`, `notification:count {count}`, `badges:refresh`,
`session:ended`. Messages are shaped for each receiver (for example `isMine`, `canDelete`), and
only people allowed in a conversation receive its events.

Error codes kept from the website contract: `VALIDATION`, `INVALID_CREDENTIALS`, `ACCOUNT_INACTIVE`,
`CODE_WRONG`, `CODE_EXPIRED`, `SESSION_ENDED`, `TOO_SOON`, `TOO_MANY_ATTEMPTS`, `NOT_SIGNED_IN`,
`PASSWORD_CHANGE_REQUIRED`, `FORBIDDEN`, `*_NOT_FOUND`, `NOT_ALLOWED_NOW`, `ALREADY_REVIEWED`,
`ALREADY_ASSIGNED`, `FILE_REFUSED`, `FILE_TOO_LARGE`, `CATEGORY_IN_USE`, `HAS_TICKETS`,
`OWN_ACCOUNT`, `SERVICE_UNAVAILABLE`, `SERVER_ERROR`.

## 7. Roadmap

| Step | Work | Depends on | Tests written in the same step |
| --- | --- | --- | --- |
| 1 | Project, configuration, database connection, errors, logging, cleaning, models, counters, app and health | none | unit: cleaning, validators |
| 2 | Email service and records; audit service | 1 | unit: delivery retries |
| 3 | Authentication, codes, sessions and refresh, passwords, RBAC middleware, rate limits | 1, 2 | unit UT-20..22, UT-36, UT-37; API FT-1.5, FT-1.6, FT-11.4 |
| 4 | Account requests, users, technicians, profile, files | 3 | API FT-1.1..1.4, FT-1.7, UT-40 |
| 5 | Categories, SLA rules, priority rules, settings, audit logs | 3 | unit UT-01..02; API FT-4.1, FT-10.x |
| 6 | Tickets: classification engine, SLA, assignment, state machine, submission, staff actions, deletion and recovery | 4, 5 | unit UT-03..09, UT-23..35; API FT-3.x, FT-4.2 |
| 7 | Socket.IO hub, notifications, badges, ticket chat, conversations, presence | 6 | API FT-6.x; integration IT-05, IT-06, IT-07 |
| 8 | Trust Center | 6, 7 | unit UT-38; API FT-5.x; IT-09 |
| 9 | Knowledge Base | 5 | API FT-7.x |
| 10 | Dashboards, reports and export, global search | 6, 8 | API FT-8.x, FT-9.x, FT-10.5; IT-12 |
| 11 | SLA sweep job | 6, 7 | unit UT-05..10; IT-08 |
| 12 | Bootstrap (first Admin and reference data) and development seed | all | seed runs on an empty test database |
| 13 | Website integration: HTTP client with silent renewal, Socket.IO client, replace the mock functions, Vite proxy | all | the existing browser checks against the real stack |
| 14 | Review against this plan; fix; documentation | 13 | regression: every suite again |

Test strategy:

- **Unit** (`node --test tests/unit`): pure functions with controlled time and data.
- **API/integration** (`node --test tests/api`): the real app on a random port with its own
  in-memory MongoDB replica set per test file (`isaiah_it_support_test_<random>`, stopped
  afterwards; never Atlas: the tests do not read `.env` and the configuration refuses Atlas in tests); email captured by a test transport and checked in `emaildeliveries`; Socket.IO clients
  for live events.
- **End-to-end**: Chrome scripts against the website and backend together, for every role.
- **Coverage**: `node --test --experimental-test-coverage`.
- Results are reported as run: passed, failed, not run with the reason.

## 8. Data and secrets

- No account, password or statistic is written into the code. `npm run setup` creates the first
  Admin from values typed in or given in `.env`, and the reference data the SRS defines (the six
  service categories, the default settings).
- There is no demo or sample data: the application data in Atlas is entered by its users.
  Dashboards and reports are always computed from the database.
- Secrets (`JWT_SECRET`, SMTP password, database URL) live only in `.env`; logs never contain
  passwords, codes, tokens or cookies.

## 9. Changes during the build

- **Tickets: optimistic concurrency.** Two people changing the same ticket at once: the second change gets 409 NOT_ALLOWED_NOW instead of silently overwriting the first.
- **Report evidence is kept.** Files attached to a Trust Center report (and chat files saved in its snapshot) stay when the message or the ticket is removed later.
- **Security fix found by the tests.** The conversation list gave technicians every ticket chat, because of a duplicated filter key. It now gives only their own; covered by `communication.test.js`.
- **Technician response to a report (REQ-5.7).** API only (`POST /api/misconduct-reports/:id/response`) and tested. No page of the website uses it yet.
- **Password reset link.** The link is `/reset-password#token=…`. A fragment is never sent to a server or in a Referer header, and the website already read it there.
- **Account approval.** Corrections are optional: fields that are not sent keep the values of the request.
- **Atlas.** `MONGODB_URI` accepts a MongoDB Atlas string. A string without a database name uses `isaiah_it_support`, not the driver's default `test`. The log shows the hosts only.
- **Time zone.** Dashboard weeks and monthly reports use the server's time zone. Audit-log dates are sent by the website as the start and the end of the chosen days in the user's time zone.
- **Dependencies.**
  - `ws` is pinned to 8.23.1 or later (advisory GHSA-37g9-w4hg-h9qr) in both packages.
  - `npm audit` still lists a moderate finding in `glob`, reached through ExcelJS → archiver. It concerns glob ignore patterns, which ExcelJS does not use.
- **Database outage.** The outage test really closes the database connection: requests get 503 SERVICE_UNAVAILABLE and health reports the database down, then everything recovers after reconnecting.
- **Data.**
  - No demo data. The demo seed (`npm run seed:demo`) was removed, so no script can write example records into Atlas.
  - `npm run setup` creates the 6 service categories, the settings and the first Admin (from the details typed in) in Atlas. It only adds what is missing.
  - The tests start their own in-memory MongoDB per test file. They ignore `.env` and are refused Atlas by the configuration.
- **MongoDB Atlas only.**
  - `MONGODB_URI` is required. There is no local default and no fallback.
  - A missing value, a placeholder, `localhost` or any host outside `*.mongodb.net` stops the start with a clear message.
  - When Atlas cannot be reached at start, the server stops and names the cause; while running, requests get 503.

# Municipal Citizen Complaint Portal

A working municipal complaint and service portal for citizens, municipal
officers and administrators.

**Live app:** <https://municipal-corporation.onrender.com>

## What the app does

### Citizens

- Create an account and sign in with email and password
- Report a civic complaint with a description, category, ward, address and up
  to 5 photos
- Track a complaint by its code and follow the status timeline
- File a garbage pickup request with a photo
- Read municipal announcements
- Rate a resolved complaint and send feedback

### Officers

- Sign in with the email and password that an admin created for them
- Open the Officer Section and see the complaint list, workload counters,
  status updates and citizen replies
- A citizen account is refused on the officer sign-in tab

### Administrators

- Sign in with the admin account that the server creates from the environment
- Review complaints and statistics
- List and create officer accounts (name, email, password, ward)
- Publish announcements and answer correction requests

## Stack

| Part | Technology |
| --- | --- |
| Page | One HTML file with CSS and plain JavaScript, served by the API |
| API | Node.js and Express |
| Database | Turso cloud database (SQLite-compatible, `@libsql/client`) |
| Login | Email and password with a JSON Web Token |
| Photos | Stored in the database and served by `GET /api/files/:id` |

The page and the API share one address, so the browser needs no second server.
Photos are shrunk in the browser before upload: at most 1200 pixels wide and
JPEG quality 0.8. Each file may be up to 5 MB, and one complaint may have up to
5 files.

## Run it on your computer

You need Node.js 18 or newer.

```bash
cd municipal-backend
npm install
cp .env.example .env    # then fill in the values below
npm start
```

Open <http://localhost:4000>. The server creates the tables on the first start,
and it creates the first admin account from `ADMIN_EMAIL` and `ADMIN_PASSWORD`.

For local work you can keep the database in a file instead of the cloud. Set
`TURSO_DATABASE_URL=file:./data/municipal.db` and leave `TURSO_AUTH_TOKEN`
empty.

### Environment variable names

Put them in `municipal-backend/.env` or in the host's settings. Never commit
the values.

| Name | Use |
| --- | --- |
| `JWT_SECRET` | Secret for the login token. The server will not start without it. |
| `TURSO_DATABASE_URL` | Cloud database URL, or a `file:` path for a local database |
| `TURSO_AUTH_TOKEN` | Cloud database token. Not needed for a local file. |
| `ADMIN_EMAIL` | Email of the first admin account |
| `ADMIN_PASSWORD` | Password of the first admin account |
| `DATABASE_FILE` | Local database file used when `TURSO_DATABASE_URL` is empty |
| `PORT` | Port for the API. Default `4000`. |

The server creates the admin only when no admin account exists yet.

## Deploy

The repository has a Render blueprint in `render.yaml` and a short guide in
[DEPLOY.md](DEPLOY.md). The host runs `npm install` and `npm start` in
`municipal-backend`, checks `/api/health`, and reads the same variable names as
above.

## API overview

| Method | Path | Who |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Anyone |
| `POST` | `/api/auth/login` | Anyone |
| `GET` | `/api/me` | Signed-in user |
| `PATCH` | `/api/me` | Signed-in user (name, phone, ward) |
| `POST` | `/api/me/password` | Signed-in user |
| `GET` | `/api/complaints` | Signed-in user (staff see all) |
| `POST` | `/api/complaints` | Signed-in user |
| `PATCH` | `/api/complaints/:id/status` | Officer or admin |
| `POST` | `/api/complaints/:id/replies` | Officer or admin |
| `GET` | `/api/pickups`, `POST /api/pickups` | Signed-in user |
| `GET` | `/api/announcements` | Anyone |
| `GET` | `/api/admin/officers` | Admin |
| `POST` | `/api/admin/officers` | Admin |
| `PATCH` | `/api/admin/officers/:id` | Admin (ward, active, password) |
| `GET` | `/api/files/:id` | Anyone |
| `GET` | `/api/health` | Anyone |

## Project structure

```text
.
├── index.html              # The whole page: HTML, CSS and browser JavaScript
├── municipal-backend/
│   ├── src/server.js       # Express routes, uploads, login checks
│   ├── src/db.js           # Turso client, tables and queries
│   ├── .env.example        # Variable names for a local run
│   └── package.json
├── render.yaml             # Host blueprint
├── DEPLOY.md               # Deployment steps
└── README.md
```

## Notes

- Complaint codes look like `MCC-2026-001180`.
- The ward map, worker positions and some hotspot counts are sample content
  for the page layout. Complaint, pickup, account and announcement data are
  real and stored in the database.
- Do not put passwords or tokens in this file or in any file in the repository.

## Team

This project was developed by the team **Code Debuggers**:

1. Rajat Kapoor
2. Pranjal Mishra
3. Arpit Yadav
4. Prajjuwal Shukla

## License

Choose a license that matches your intended use, for example the MIT License.
Check the licenses of third-party assets before you publish the repository.

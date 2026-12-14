# Put the portal online

The portal is two free parts: a **hosted database** (Turso) and a **web service** (Render).
The database is on the internet, so your data survives restarts of the web service.

## Step 1 — Make a free database on Turso

1. Open <https://turso.tech> and sign up with GitHub.
2. Make a new database. Pick a name, for example `municipal-portal`.
3. Copy two values from the database page:
   - the **URL**, like `libsql://municipal-portal-yourname.turso.io`
   - a **token**: make a token for this database and copy it
4. Keep both values in a safe place. You will paste them into Render.

## Step 2 — Make a free web service on Render

1. Open <https://render.com> and sign up with GitHub.
2. Choose **New → Blueprint** (or **New → Web Service**) and pick this GitHub repo.
   The repo has a `render.yaml` file, so Render fills in the settings.
3. Type these values when Render asks:

   | Name | Value |
   | --- | --- |
   | `JWT_SECRET` | a long random text, for example 40 letters and numbers |
   | `TURSO_DATABASE_URL` | the URL you copied from Turso |
   | `TURSO_AUTH_TOKEN` | the token you copied from Turso |
   | `ADMIN_EMAIL` | the email you want for the admin login |
   | `ADMIN_PASSWORD` | a strong password for that admin |

4. Click **Deploy**. The first build takes a few minutes.
5. When the status says **Live**, open the Render URL.

On the first start the server makes the tables and the admin account.
The database is hosted, so a restart or a redeploy keeps all users, complaints and photos.

## Step 3 — Log in

1. Open the Render URL. The page and the API share this one address.
2. Log in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
3. Check the admin page. Then register a normal citizen account and send one complaint with a photo.

## Notes

- Photos are stored in the database, so the free host can restart without losing them.
- Keep `JWT_SECRET` the same. If you change it, every login stops working.
- The free plan sleeps after some quiet time. The first visit after that is slow, then normal.

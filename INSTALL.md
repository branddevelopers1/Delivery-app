# Installing Delivery Planner on your own server

Each company runs its own copy. Your data (accounts, deliveries, history) stays in your own database, and nothing is shared with anyone else. You do not need to send the project to anyone to get it running.

## What you need

| Item | Notes |
| --- | --- |
| A server that runs **Node.js 20 or newer** (22 recommended) | Shared Node.js hosting (for example Hostinger), a VPS, or any machine you control |
| A **MySQL 8 or MariaDB 10.5+** database | One empty database and a user with full rights on it |
| A **domain name with HTTPS** | Login cookies are marked secure in production, so sign-in only works over HTTPS |
| A **Google Cloud account with billing turned on** | For maps, address search and route times. Google gives a monthly free credit, but billing must be enabled |
| Outbound internet access from users' phones | Receipt reading downloads a text reader from cdn.jsdelivr.net the first time it is used |

## Step 1: Get the Google keys

You create two keys in one Google Cloud project (console.cloud.google.com).

1. Create a project and enable billing.
2. Under **APIs & Services > Library**, enable: **Maps JavaScript API**, **Places API (New)**, **Geocoding API** and **Routes API**.
3. Under **Credentials**, create two API keys:
   - **Browser key** (`GOOGLE_BROWSER_KEY`). Restrict it to **Websites (HTTP referrers)** and add `https://YOUR-DOMAIN/*`. Under API restrictions, allow Maps JavaScript API, Places API (New) and Geocoding API.
   - **Server key** (`GOOGLE_SERVER_KEY`). Under API restrictions, allow **Routes API** only. If your server has a fixed IP address, also restrict by IP.
4. Optional: set a daily quota or budget alert so a runaway bill is impossible.

The browser key is visible to anyone who uses the site, which is why the referrer restriction matters. The server key never leaves your server.

## Step 2: Create the database

Create an empty database and a user for it. Note the host, port, database name, user and password. The app creates and updates its own tables on every start, so there is nothing to import.

## Step 3: Set the environment variables

Never put these in the code or share them.

| Variable | Required | What it is |
| --- | --- | --- |
| `DB_HOST` | no (default `127.0.0.1`) | Database host. Use `127.0.0.1`, not `localhost`, on most hosts |
| `DB_PORT` | no (default `3306`) | Database port |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | **yes** | Database name and login |
| `JWT_SECRET` | **yes** | A random string of at least 32 characters used to sign login cookies. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `GOOGLE_BROWSER_KEY` | **yes** | The browser key from Step 1 |
| `GOOGLE_SERVER_KEY` | **yes** | The server key from Step 1 |
| `NODE_ENV` | recommended | `production` on a real server (turns on secure cookies). Use `development` only when testing over plain http on your own computer |
| `PORT` | no (default `3000`) | Port the app listens on. Most hosts set this for you |
| `INVITE_CODE` | no | Optional fallback sign-up code. You can set proper driver and dispatch codes inside the app instead (Step 5) |

If `DB_USER`, `DB_PASSWORD`, `DB_NAME` or `JWT_SECRET` is missing, or `JWT_SECRET` is shorter than 32 characters, the app refuses to start and says why in its log.

## Step 4: Install it

Pick the option that matches your server.

### Option A: Hostinger Node.js hosting (or similar shared Node hosting)

1. In your hosting control panel, create a **Node.js** website for your domain and a **MySQL database** (Step 2).
2. Zip the project so that `package.json`, `server.js`, `dispatch.js`, `dashboard.js`, `public/` and the other files are at the **top level of the zip** (not inside a folder). Name it `route-app.zip`.
3. Upload the zip to the website's `public_html` folder and do not unzip it.
4. Add the environment variables from Step 3 in the website's Node.js settings.
5. Start a build from the uploaded archive with: Node.js **22**, application type **Express**, entry file **server.js**, package manager **npm**, root directory the top of the archive, no build command.
6. When the build finishes, open your domain. Hosts that put idle apps to sleep will take a few seconds on the first request after a quiet spell. That is normal.

To update later, upload a new zip the same way and run another build. Your data stays in the database.

### Option B: Your own VPS or server

```bash
# 1. Put the project in a folder, then:
cd route-app
npm install --omit=dev

# 2. Create a .env file with the variables from Step 3, then start (Node 20.6+):
node --env-file=.env server.js
```

For a real server, run it under a process manager so it restarts on its own, and put a web server in front of it that provides HTTPS. Example with systemd (`/etc/systemd/system/deliveryplanner.service`):

```ini
[Unit]
Description=Delivery Planner
After=network.target mysql.service

[Service]
WorkingDirectory=/srv/route-app
EnvironmentFile=/srv/route-app/.env
ExecStart=/usr/bin/node server.js
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl enable --now deliveryplanner`. Point nginx or Caddy at `http://127.0.0.1:3000` and get a free HTTPS certificate (for example with Let's Encrypt). Keep the `X-Forwarded-Proto` header on, because the app trusts one proxy in front of it.

### Option C: Try it on your own computer first

1. Install Node.js and MySQL, create an empty database.
2. In the project folder run `npm install`.
3. Create a `.env` with the variables from Step 3, using `NODE_ENV=development` and a browser key that allows `http://localhost:3000/*`.
4. Run `node --env-file=.env server.js` and open http://localhost:3000.

## Step 5: First sign-in and setup (do this right away)

1. **Create the first account immediately**, before you share the web address with anyone. **The first account created on a new installation becomes the admin.** If you left `INVITE_CODE` empty it needs no code; if you set `INVITE_CODE`, enter it for this first account too. Leaving it empty at first is simplest, because you set the real codes in the Admin page next, and from then on only people with a code can sign up.
2. Sign in, then tap **Admin** in the header. Set one invite code for **drivers** and a different one for **dispatch**.
3. Create your dispatch account (open the site in another browser or sign out, choose **Create account**, **I'm a dispatcher**, and use the dispatch code). Its Settings page opens: enter your **company name** and **pickup location**.
4. On the **Dispatch** page, add each driver by email after they create their own account.
5. Optional: in **Admin > Texting app pictures**, upload a picture for each texting app button.
6. Send people the address and their code, and point them to the **Help** page (the **Help** button in the app, or `/help.html`). It has a walkthrough for drivers, dispatch, customers and the admin.

## Keeping it healthy

- **Back up the database** on a schedule (your host's backup tool, or `mysqldump`). It holds everything.
- **Keep keys private.** If a key leaks, create a new one in Google Cloud, update the variable and restart the app. To sign everyone out, change `JWT_SECRET`.
- **Updates:** replace the project files with the new version and restart (or rebuild). Database changes are applied automatically on start.
- **Watch Google usage** in the Cloud console. Each route search uses the Routes API and each address search or receipt lookup uses Places or Geocoding.

## If something goes wrong

| Symptom | Likely cause and fix |
| --- | --- |
| The app won't start; log says "Missing required environment variables" | A required variable is not set. Check Step 3 |
| "JWT_SECRET must be at least 32 characters" | Use a longer random secret |
| Can sign up but gets logged out immediately, or sign-in does nothing | You are on plain http with `NODE_ENV=production`. Use HTTPS, or `development` for local testing |
| Database connection errors | Use `127.0.0.1` as `DB_HOST`, and check the user has rights on the database |
| Map is blank or "this page can't load Google Maps" | Browser key missing, wrong referrer pattern, or the Maps JavaScript API is not enabled |
| Address search shows nothing | Places API (New) is not enabled for the browser key |
| "Find best routes" says the server has no routing key | `GOOGLE_SERVER_KEY` is missing, or Routes API is not enabled for it |
| Receipt upload says it can't load the text reader | The phone can't reach cdn.jsdelivr.net. Check the connection or any content blocker |
| Everything stops after a quiet period on shared hosting | The host puts idle apps to sleep and wakes them on the next visit |

## What is in the project

- `server.js` is the web server and API. `dispatch.js` and `dashboard.js` add dispatch and dashboard features.
- `public/` holds the pages: the planner (`index.html`), dispatch, dashboard, history, admin, help and the customer tracking page.
- `.env.example` lists every setting.

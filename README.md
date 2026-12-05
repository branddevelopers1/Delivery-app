# Delivery Planner (Node.js + MySQL)

Route planning for delivery drivers, with dispatch accounts that assign deliveries, customer tracking links,
dashboards and history.

- **Install it on your own server:** see [INSTALL.md](INSTALL.md).
- **How to use it:** open `/help.html` in the running app (the **Help** button), which walks through drivers,
  dispatch, customers and the admin.

Quick start: set the variables from `.env.example`, then `npm install && node --env-file=.env server.js`.
Tables are created automatically on start. The first account created becomes the admin.

Layout: `server.js` (API), `dispatch.js` (companies, drivers, deliveries), `dashboard.js` (dashboards),
`public/` (the pages).

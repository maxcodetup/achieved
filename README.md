# Achieved

A goal is achieved through activities. An activity is achieved through 30 days of deliberate action.

A minimalist, offline-capable Progressive Web App (plain HTML/CSS/JS, no dependencies).
All data stays on your device in `localStorage`. The only exception: if you turn on daily reminders, the reminder schedule is sent to the push server (see below).

## Files

| File | Purpose |
|---|---|
| `index.html` | App page, iOS home-screen meta tags |
| `styles.css` | All styling (light + dark mode) |
| `app.js` | Data model, persistence, rendering, interactions |
| `manifest.json` | PWA name, icons, standalone display |
| `service-worker.js` | Offline caching of the app shell, shows reminder notifications |
| `config.js` | Push server URL and public VAPID key |
| `discoveries.json` | Daily Discoveries: the activity library and its rules (shared by app and worker) |
| `worker/` | Cloudflare Worker that sends daily reminders (see below) |
| `icons/` | App icons (placeholders, replace freely, keep the file names) |
| `tools/generate-icons.py` | Regenerates the placeholder icons (no libraries needed) |
| `tools/stamp-build.sh` | Stamps a new build id before publishing, so installed apps update |

## Run locally

```bash
cd ~/Achieved && python3 -m http.server 8000
```

Open http://localhost:8000

## Install on iPhone

Safari only enables offline support (service workers) on **HTTPS** sites, so host it first (free, see below). Then:

1. Open the hosted URL in **Safari** on your iPhone.
2. Tap the **Share** button, then **Add to Home Screen**, then **Add**.
3. Launch **Achieved** from the home screen. It opens full-screen and works offline from then on.

*(Quick test without hosting: run the server on your Mac and open `http://<your-Mac-IP>:8000` on the iPhone while on the same Wi-Fi. It works, but without offline support, because it isn't HTTPS. Data saved there stays on that address only.)*

## Free hosting (GitHub Pages)

1. Create a free GitHub account and a new **public** repository, e.g. `achieved`.
2. Upload all files in this folder (drag and drop on the repo page works).
3. Repo **Settings**, then **Pages**, then **Source: Deploy from a branch**, branch `main`, folder `/ (root)`, then Save.
4. After a minute your app is at `https://<username>.github.io/achieved/`.

Netlify Drop (https://app.netlify.com/drop) also works: drag this folder onto the page.

Hosting only serves the app files. Your goals and progress stay on your phone; only the reminder schedule goes to the push server, and only if you turn reminders on.

## Updating the app later

Installed copies, including the iPhone Home Screen app, update themselves. Never delete and reinstall the app: that would erase its data.

To publish a change:

```bash
sh tools/stamp-build.sh && git add -A && git commit -m "Describe the change" && git push
```

`tools/stamp-build.sh` writes a new `BUILD` id into `service-worker.js`. That change is what tells installed copies a new version exists. After that:

- **Checks:** Achieved looks for a new version when it opens, when it comes back to the foreground (at most once a minute), and every 30 minutes while open.
- **Download:** the new version downloads in the background and takes over from the old one.
- **Reload:** the open app reloads once to show it. If a dialog is open or you're typing, the reload waits until you're done.
- **Caching:** app code is fetched network first, bypassing GitHub Pages' 10-minute HTTP cache, so even without a new `BUILD` a fresh launch gets the latest files. Offline, the cached copy opens.
- **Your data:** goals, completions, History and reminder settings live in `localStorage` and are never touched by updates or cache cleanup. The service worker registration, and with it the push subscription for reminders, is kept across updates.

## Known limitations

- **Data lives only on the device.** Deleting the home-screen app (or clearing Safari website data) erases it. There is no sync or backup by design.
- On iPhone, the home-screen app has storage separate from Safari tabs. Progress made in a Safari tab won't appear in the installed app.
- Completing a day asks for confirmation and is permanent: a completed day can't be undone (tapping it shows a red ring and explains why). Activities without a commitment time use plain counters (any day can be completed). Give an activity a time (Edit Activity) and its days map to calendar dates from a chosen Day 1. Each day unlocks at the commitment time, missed days are detected when the app is opened, and a missed day can still be completed later, recorded in History as late.
- The rejection vibration uses the Vibration API, which Android browsers support. iPhone has no Vibration API. On iOS 17.4–26.4 a light haptic tick is produced through the native switch control instead; Apple removed that in iOS 26.5, so newer iPhones show only the visual rejection.
- The time lock uses the phone's own clock and timezone. It prevents accidental early completion, but it isn't tamper-proof: changing the phone's clock changes what's unlocked.
- Daily reminders need the free push server in `worker/` (below). iOS only allows notifications for Home Screen apps (iOS 16.4+), after you tap **Turn On**. Reminders arrive within about a minute of the commitment time, and they need the phone to have reached the server since you last changed something. A day you complete while offline may still get its reminder.
- History (tap the clock icon on the home screen) is an append-only log stored on the device under `achieved:history`. It starts when this feature was first opened. Anything that existed before is shown as an imported baseline with no invented dates. Because days aren't calendar dates, history can't auto-mark days as missed or show an "activity date". Each event shows when it was recorded.

## Daily reminders: push server (`worker/`)

Reminders are sent by a small Cloudflare Worker (free plan) with a D1 database, deployed at `https://achieved-push.achieved-push.workers.dev` (D1 database `achieved-push`). `config.js` points the app at it. Every minute it sends a Web Push for each reminder that is due in your phone's timezone, inside the activity's 30-day cycle and not yet completed that day. It stores only what that needs: activity and goal names, commitment times, Day 1 dates, completed dates, your timezone and the push subscription.

After changing anything in `worker/src`, redeploy with `cd worker && npx wrangler deploy`. Watch it live with `npx wrangler tail achieved-push`. The secret and the database stay as they are.

The first setup, already done (for a fresh Cloudflare account):

```bash
cd worker && npm install
npx wrangler login
npx wrangler d1 create achieved-push      # put the printed database_id into wrangler.toml
npx wrangler d1 execute achieved-push --remote --file=schema.sql
node -p 'JSON.stringify(require("./.secrets/vapid.json").privateJwk)' | npx wrangler secret put VAPID_PRIVATE_JWK
npx wrangler deploy                        # prints https://achieved-push.<you>.workers.dev
```

Then set `pushServer` in `config.js` to that URL and publish the app. `worker/.secrets/vapid.json` holds the private push key. It is git-ignored: keep a copy somewhere safe, because losing it means every device has to turn reminders on again.

## Daily Discoveries (beta)

Up to three tiny activity ideas a day ("Drink one full glass of water", "Roll your shoulders backwards 10 times"), sent as push notifications by the same worker. Discoveries use the same browser notification permission and push subscription as Daily Reminders; there is no separate permission. If notifications are already on for Achieved, Discoveries turn on automatically (a one-time banner says so, with Turn off). Otherwise the banner's **Turn On** runs the existing reminders flow, which asks the browser only if it hasn't been asked; after a denial it never asks again. On/off for Discoveries is an internal preference (`achieved:discover`), not a permission.

- **Library and rules** are in `discoveries.json`: windows (morning 08:00–11:00, afternoon 12:00–16:00, evening 17:00–20:00), quiet hours 21:00–08:00, max 3 per rolling 24 hours, at least 3 hours apart, 7-day repeat avoidance, 30-day pause after "Not interested" (then shown at a quarter of the usual rate). Edit it to add or change activities; keep ids stable. Changing it needs both a worker deploy (the worker bundles it) and an app publish.
- **Scheduling** (`worker/src/discoveries.js`): for each device and local date, one random minute per window, seeded from the device id and date, so every cron run agrees on the plan without storing it. Times are in the phone's current timezone (sent with every sync). What was actually sent (or skipped) is stored per window in `discovery_sent`, which enforces one per window and the 24-hour, gap and repeat rules, even across a timezone change. A window is skipped when nothing is eligible. If the cron misses a minute it catches up for 10 minutes, never later.
- **Social proof** is real or absent: the worker counts devices that added the activity, and shows "N Achieved users have added this activity." only when N ≥ 5; otherwise neutral copy.
- **Tapping** a notification opens `#/discover/<id>/<time>/<count>`. Opening it changes nothing. "Add to My Activities" uses the normal New Activity sheet (the person picks the goal and can edit the name and time); "Not interested" only records the dismissal. The app stores this in `achieved:discover` and syncs just the ids to the worker.
- **Delivery** while the app is closed works the same way as reminders (Web Push from the worker). On iPhone it needs iOS 16.4+ and Achieved added to the Home Screen.
- **Deploying**: `npx wrangler d1 execute achieved-push --remote --file=schema.sql` (adds two tables, touches nothing else), then `npx wrangler deploy`, then publish the app.


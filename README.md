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

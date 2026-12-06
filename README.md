# Achieved

A goal is achieved through activities. An activity is achieved through 30 days of deliberate action.

A minimalist, offline-capable Progressive Web App (plain HTML/CSS/JS, no dependencies, no backend).
All data stays on your device in `localStorage`.

## Files

| File | Purpose |
|---|---|
| `index.html` | App page, iOS home-screen meta tags |
| `styles.css` | All styling (light + dark mode) |
| `app.js` | Data model, persistence, rendering, interactions |
| `manifest.json` | PWA name, icons, standalone display |
| `service-worker.js` | Offline caching of the app shell |
| `icons/` | App icons (placeholders, replace freely, keep the file names) |
| `tools/generate-icons.py` | Regenerates the placeholder icons (no libraries needed) |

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

Hosting only serves the app files. Your goals and progress never leave your phone.

## Updating the app later

Edit files, then change `CACHE_VERSION` in `service-worker.js` (e.g. `achieved-v3`) and re-upload.
Installed copies pick up the new version the next time they're opened (it applies on the following launch).

## Known limitations

- **Data lives only on the device.** Deleting the home-screen app (or clearing Safari website data) erases it. There is no sync or backup by design.
- On iPhone, the home-screen app has storage separate from Safari tabs. Progress made in a Safari tab won't appear in the installed app.
- The 30 days are counters, not calendar dates. Day 1 is whenever you start.
- History (tap the clock icon on the home screen) is an append-only log stored on the device under `achieved:history`. It starts when this feature was first opened. Anything that existed before is shown as an imported baseline with no invented dates. Because days aren't calendar dates, history can't auto-mark days as missed or show an "activity date". Each event shows when it was recorded.

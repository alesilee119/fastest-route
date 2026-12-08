# Fastest Route

Mobile-friendly web app that finds the fastest driving route between two places using Google's live / predicted traffic.

Live: https://alesilee119.github.io/fastest-route/

## Features
- Saved favourites (Home, Office, Soccer field, custom labels) stored on the device (localStorage); one-tap chips for From and To, swap button, edit/delete
- Recent trips (last 5), tap to run again
- Best time to leave: compares traffic-aware drive times for leaving now, +15, +30, +45, +60, +90 and +120 min
- "Arrive by" mode: suggests the latest departure that still arrives on time
- Installable on iPhone via Safari → Share → Add to Home Screen (standalone PWA, service worker caches the app shell)
- From / To with Google Places autocomplete (Places API New, `PlaceAutocompleteElement`), biased to the Greater Toronto Area
- "Use my location" for the starting point
- Optional departure time (default: now)
- Avoid tolls / avoid highways toggles
- Routes API `computeRoutes` (DRIVE, `TRAFFIC_AWARE_OPTIMAL`, alternatives), sorted by traffic time, fastest highlighted, with "+N min" for alternatives
- Routes drawn on a Google map (fastest in blue); tap a route card or a line on the map to select it
- "Open in Google Maps" link for turn-by-turn navigation (opens the Google Maps app on iPhone)
- Home Screen icon / web app manifest

## Files
- `index.html`, `app.js`, `style.css` – the app (static, no build step)
- `manifest.json`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png` – Home Screen / PWA icons

## API key
The Google Maps browser key is embedded in the page (it must be, for client-side Maps JS). It is restricted by HTTP referrer to
`alesilee119.github.io/*` and to the Maps JavaScript API, Places API (New) and Routes API.

## Releasing an update
The service worker (`sw.js`) caches the app shell with a versioned cache name (`fastest-route-fr-vN`). When releasing changes, bump
`CACHE_VERSION` in `sw.js`. The new service worker installs in the background and activates after the app is closed, so the update
shows the next time the app is opened.

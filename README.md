# Fastest Route

Mobile-friendly web app that finds the fastest driving route between two places using Google's live / predicted traffic.

Live: https://alesilee119.github.io/fastest-route/

## Features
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

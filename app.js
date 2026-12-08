/* Fastest Route — plain ES, no build step. */
(function () {
  "use strict";

  const API_KEY = "AIzaSyAqcShnwf2hZFBdTM6XVg9GFDxeZw-6quM";

  const GTA_CENTER = { lat: 43.75, lng: -79.42 };
  const BIAS_RADIUS_M = 50000;
  const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
  const FIELD_MASK = [
    "routes.duration",
    "routes.staticDuration",
    "routes.distanceMeters",
    "routes.polyline.encodedPolyline",
    "routes.description",
    "routes.routeLabels",
    "routes.warnings"
  ].join(",");
  const REQUEST_TIMEOUT_MS = 20000;

  const COLORS = {
    selected: "#1a73e8",
    selectedCasing: "#0b4fb3",
    alt: "#8796ab"
  };

  const state = {
    ready: false,
    busy: false,
    map: null,
    MarkerCtor: null,
    fromEl: null,
    toEl: null,
    from: { selection: null, text: "", pending: null, seq: 0 },
    to: { selection: null, text: "", pending: null, seq: 0 },
    routes: [],
    selectedIndex: 0,
    overlays: [],
    markers: [],
    lastOrigin: null,
    lastDestination: null,
    abort: null
  };

  const dom = {};

  /* ---------------- Utilities ---------------- */

  function $(id) {
    return document.getElementById(id);
  }

  function sanitize(msg) {
    let s = String(msg == null ? "" : msg);
    if (API_KEY) s = s.split(API_KEY).join("[hidden]");
    // Strip anything that looks like a Google API key.
    s = s.replace(/AIza[0-9A-Za-z_\-]{20,}/g, "[hidden]");
    return s;
  }

  function userError(message) {
    const err = new Error(message);
    err.userMessage = message;
    return err;
  }

  function showError(message) {
    if (!dom.error) return;
    dom.error.textContent = sanitize(message);
    dom.error.hidden = false;
  }

  function hideError() {
    if (!dom.error) return;
    dom.error.hidden = true;
    dom.error.textContent = "";
  }

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function isMobileLayout() {
    return !!(window.matchMedia && window.matchMedia("(max-width: 899px)").matches);
  }

  function parseDurationSeconds(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value !== "string") return NaN;
    const m = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim());
    return m ? parseFloat(m[1]) : NaN;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function formatDuration(sec) {
    if (!isFinite(sec)) return "—";
    const totalMin = Math.max(1, Math.round(sec / 60));
    if (totalMin < 60) return totalMin + " min";
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return h + " h " + pad2(m) + " min";
  }

  function formatDiff(sec) {
    if (!isFinite(sec)) return "";
    const min = Math.round(sec / 60);
    if (min <= 0) return "About the same";
    if (min < 60) return "+" + min + " min";
    const h = Math.floor(min / 60);
    return "+" + h + " h " + pad2(min % 60) + " min";
  }

  function formatKm(meters) {
    if (typeof meters !== "number" || !isFinite(meters)) return "—";
    return (meters / 1000).toFixed(1) + " km";
  }

  function formatTimeOfDay(date) {
    try {
      return date.toLocaleString("en-CA", {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit"
      });
    } catch (e) {
      return date.toString();
    }
  }

  function toLatLngLiteral(loc) {
    if (!loc) return null;
    const lat = typeof loc.lat === "function" ? loc.lat() : loc.lat;
    const lng = typeof loc.lng === "function" ? loc.lng() : loc.lng;
    if (typeof lat !== "number" || typeof lng !== "number" || !isFinite(lat) || !isFinite(lng)) return null;
    return { lat: lat, lng: lng };
  }

  /** Parses "YYYY-MM-DDTHH:mm[:ss]" as LOCAL time (avoids Safari parsing quirks). */
  function parseLocalDateTime(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(value || "");
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0), 0);
    return isNaN(d.getTime()) ? null : d;
  }

  function toLocalInputValue(date) {
    return (
      date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
      "T" + pad2(date.getHours()) + ":" + pad2(date.getMinutes())
    );
  }

  /* ---------------- Loading states ---------------- */

  function setBusy(busy) {
    state.busy = busy;
    if (!dom.findBtn) return;
    dom.findBtn.disabled = busy;
    dom.findBtn.classList.toggle("is-loading", busy);
    dom.findBtn.setAttribute("aria-busy", busy ? "true" : "false");
    const text = dom.findBtn.querySelector(".btn-text");
    if (text) text.textContent = busy ? "Finding routes…" : "Find fastest route";
  }

  function setLocating(locating) {
    if (!dom.locBtn) return;
    dom.locBtn.disabled = locating;
    dom.locBtn.classList.toggle("is-loading", locating);
    dom.locBtn.setAttribute("aria-busy", locating ? "true" : "false");
    const text = dom.locBtn.querySelector(".chip-text");
    if (text) text.textContent = locating ? "Locating…" : "Use my location";
  }

  function setFromStatus(text) {
    if (!dom.fromStatus) return;
    if (text) {
      dom.fromStatus.textContent = text;
      dom.fromStatus.hidden = false;
    } else {
      dom.fromStatus.textContent = "";
      dom.fromStatus.hidden = true;
    }
  }

  /* ---------------- Autocomplete ---------------- */

  function readElementText(el, ev) {
    try {
      if (el && typeof el.value === "string") return el.value;
    } catch (e) { /* ignore */ }
    try {
      if (ev && typeof ev.composedPath === "function") {
        const path = ev.composedPath();
        if (path && path[0] && typeof path[0].value === "string") return path[0].value;
      }
    } catch (e) { /* ignore */ }
    try {
      if (ev && ev.target && typeof ev.target.value === "string") return ev.target.value;
    } catch (e) { /* ignore */ }
    return null;
  }

  function setElementText(el, text) {
    try {
      el.value = text;
    } catch (e) { /* not supported in this version — status line covers it */ }
  }

  async function storePlace(which, place) {
    const field = state[which];
    const seq = ++field.seq;
    const task = (async function () {
      try {
        if (!place) throw new Error("no place");
        await place.fetchFields({ fields: ["displayName", "formattedAddress", "location", "id"] });
        if (seq !== field.seq) return; // superseded by a newer selection or edit
        const location = toLatLngLiteral(place.location);
        const label = place.formattedAddress || place.displayName || "";
        field.selection = {
          placeId: place.id || null,
          location: location,
          label: label,
          isCurrentLocation: false
        };
        field.text = label || field.text;
        if (which === "from") setFromStatus("");
        hideError();
      } catch (err) {
        if (seq !== field.seq) return;
        field.selection = null;
        showError("Couldn't load details for that place. Try selecting it again or type a full address.");
      } finally {
        if (seq === field.seq) field.pending = null;
      }
    })();
    field.pending = task;
    return task;
  }

  function createAutocomplete(PlaceAutocompleteElement, box, which, placeholder, labelText) {
    const options = {
      requestedRegion: "ca",
      locationBias: { center: GTA_CENTER, radius: BIAS_RADIUS_M }
    };
    let el;
    try {
      el = new PlaceAutocompleteElement(options);
    } catch (e) {
      el = new PlaceAutocompleteElement({});
      Object.keys(options).forEach(function (k) {
        try { el[k] = options[k]; } catch (e2) { /* ignore */ }
      });
    }
    try { el.placeholder = placeholder; } catch (e) { /* ignore */ }
    try { el.setAttribute("placeholder", placeholder); } catch (e) { /* ignore */ }
    el.id = which + "-autocomplete";
    el.setAttribute("aria-label", labelText);
    el.classList.add("place-ac");
    box.appendChild(el);

    const field = state[which];

    // Current API: gmp-select with placePrediction.
    el.addEventListener("gmp-select", function (event) {
      try {
        const prediction = event && event.placePrediction;
        if (!prediction || typeof prediction.toPlace !== "function") return;
        storePlace(which, prediction.toPlace());
      } catch (e) {
        showError("Couldn't use that suggestion. Please try again.");
      }
    });

    // Older beta API fallback: gmp-placeselect with event.place.
    el.addEventListener("gmp-placeselect", function (event) {
      if (event && event.place) storePlace(which, event.place);
    });

    // Input events are composed, so they reach the host element.
    el.addEventListener("input", function (event) {
      field.seq++; // invalidate any in-flight selection fetch
      field.pending = null;
      field.selection = null;
      const text = readElementText(el, event);
      if (text !== null) field.text = text;
      if (which === "from") setFromStatus("");
      hideError();
    });

    function onPlacesError() {
      showError("Address suggestions are unavailable right now (Google Places API error). You can still type a full address and search.");
    }
    el.addEventListener("gmp-error", onPlacesError);
    el.addEventListener("gmp-requesterror", onPlacesError);

    return el;
  }

  /* ---------------- Geolocation ---------------- */

  function useMyLocation() {
    hideError();
    if (!("geolocation" in navigator)) {
      showError("Location isn't supported on this device. Please type a starting address.");
      return;
    }
    if (window.isSecureContext === false) {
      showError("Location requires a secure (https) connection. Please type a starting address.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        setLocating(false);
        const c = pos && pos.coords;
        if (!c || !isFinite(c.latitude) || !isFinite(c.longitude)) {
          showError("Your location is unavailable right now. Try again or type an address.");
          return;
        }
        const field = state.from;
        field.seq++;
        field.pending = null;
        field.selection = {
          placeId: null,
          location: { lat: c.latitude, lng: c.longitude },
          label: "My location",
          isCurrentLocation: true
        };
        field.text = "My location";
        if (state.fromEl) setElementText(state.fromEl, "My location");
        const acc = isFinite(c.accuracy) ? " (±" + Math.round(c.accuracy) + " m)" : "";
        setFromStatus("Using your current location" + acc);
        if (state.map) {
          state.map.panTo({ lat: c.latitude, lng: c.longitude });
          if (state.map.getZoom() < 12) state.map.setZoom(13);
        }
      },
      function (err) {
        setLocating(false);
        const code = err && err.code;
        if (code === 1) {
          showError("Location permission was denied. Allow location access for this site in your browser settings, or type a starting address.");
        } else if (code === 3) {
          showError("Finding your location took too long. Try again or type a starting address.");
        } else {
          showError("Your location is unavailable right now. Try again or type a starting address.");
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  }

  /* ---------------- Request building ---------------- */

  /** Resolve a field into an endpoint: {placeId?, location?, text, label, isCurrentLocation}. */
  function resolveEndpoint(which) {
    const field = state[which];
    const el = which === "from" ? state.fromEl : state.toEl;
    if (field.selection) {
      const s = field.selection;
      return {
        placeId: s.placeId || null,
        location: s.location || null,
        text: s.label || field.text || "",
        label: s.label || field.text || "",
        isCurrentLocation: !!s.isCurrentLocation
      };
    }
    let text = readElementText(el, null);
    if (text === null) text = field.text;
    text = (text || "").trim();
    if (!text) return null;
    return { placeId: null, location: null, text: text, label: text, isCurrentLocation: false };
  }

  function endpointToWaypoint(ep) {
    if (ep.placeId) return { placeId: ep.placeId };
    if (ep.location) {
      return { location: { latLng: { latitude: ep.location.lat, longitude: ep.location.lng } } };
    }
    return { address: ep.text };
  }

  /**
   * Builds the Routes API computeRoutes request body.
   * @param {object} origin endpoint
   * @param {object} destination endpoint
   * @param {{avoidTolls:boolean, avoidHighways:boolean, departureTime?:string}} options
   */
  function buildRoutesRequest(origin, destination, options) {
    const opts = options || {};
    const body = {
      origin: endpointToWaypoint(origin),
      destination: endpointToWaypoint(destination),
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_AWARE_OPTIMAL",
      computeAlternativeRoutes: true,
      languageCode: "en-CA",
      units: "METRIC",
      routeModifiers: {
        avoidTolls: !!opts.avoidTolls,
        avoidHighways: !!opts.avoidHighways
      }
    };
    if (opts.departureTime) body.departureTime = opts.departureTime;
    return body;
  }
  // Expose for inspection/debugging (contains no secrets).
  window.buildRoutesRequest = buildRoutesRequest;

  /** Returns {ok:true, departureTime?:string, date?:Date} or {ok:false, message}. */
  function readDepartureTime() {
    const raw = dom.depart ? dom.depart.value : "";
    if (!raw) return { ok: true };
    const date = parseLocalDateTime(raw);
    if (!date) return { ok: false, message: "Please enter a valid departure date and time." };
    const diff = date.getTime() - Date.now();
    if (diff < -60000) return { ok: false, message: "Departure time must be in the future" };
    if (diff <= 60000) return { ok: true }; // effectively "now"
    return { ok: true, departureTime: date.toISOString(), date: date };
  }

  /* ---------------- Routes API ---------------- */

  async function fetchRoutes(body) {
    if (state.abort) {
      try { state.abort.abort(); } catch (e) { /* ignore */ }
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    state.abort = controller;
    let timedOut = false;
    const timer = setTimeout(function () {
      timedOut = true;
      if (controller) controller.abort();
    }, REQUEST_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(ROUTES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": API_KEY,
          "X-Goog-FieldMask": FIELD_MASK
        },
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) throw userError("Google Maps took too long to respond. Please try again.");
      if (err && err.name === "AbortError") {
        const e = new Error("superseded");
        e.superseded = true;
        throw e;
      }
      throw userError("Network error. Check your connection and try again.");
    }
    clearTimeout(timer);
    if (state.abort === controller) state.abort = null;

    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }

    if (!res.ok) {
      const apiMsg = data && data.error && typeof data.error.message === "string" ? data.error.message : "";
      if (res.status === 403) {
        throw userError("Google Maps rejected the request. The API key may not allow this website or the Routes API isn't enabled.");
      }
      if (res.status === 400) {
        throw userError(apiMsg ? sanitize(apiMsg) : "The route request was invalid. Check the addresses and try again.");
      }
      if (res.status === 401) {
        throw userError("Google Maps rejected the request. The API key may not allow this website or the Routes API isn't enabled.");
      }
      if (res.status === 429) {
        throw userError("Too many requests right now. Please wait a moment and try again.");
      }
      throw userError("Google Maps returned an error (HTTP " + res.status + "). Please try again.");
    }

    const routes = data && Array.isArray(data.routes) ? data.routes : [];
    if (!routes.length) throw userError("No driving route found between these places.");
    return routes;
  }

  function normalizeRoutes(raw) {
    const decode = google.maps.geometry && google.maps.geometry.encoding && google.maps.geometry.encoding.decodePath;
    const list = [];
    raw.forEach(function (r, i) {
      if (!r) return;
      let path = [];
      try {
        const enc = r.polyline && r.polyline.encodedPolyline;
        if (enc && decode) path = decode(enc);
      } catch (e) {
        path = [];
      }
      const durationSec = parseDurationSeconds(r.duration);
      const staticSec = parseDurationSeconds(r.staticDuration);
      list.push({
        originalIndex: i,
        durationSec: isFinite(durationSec) ? durationSec : (isFinite(staticSec) ? staticSec : Infinity),
        staticSec: staticSec,
        distanceMeters: typeof r.distanceMeters === "number" ? r.distanceMeters : NaN,
        description: typeof r.description === "string" ? r.description : "",
        labels: Array.isArray(r.routeLabels) ? r.routeLabels : [],
        warnings: Array.isArray(r.warnings) ? r.warnings.filter(function (w) { return typeof w === "string" && w; }) : [],
        path: path
      });
    });
    list.sort(function (a, b) { return a.durationSec - b.durationSec; });
    return list;
  }

  /* ---------------- Map rendering ---------------- */

  function clearMapOverlays() {
    state.overlays.forEach(function (o) {
      try { o.line.setMap(null); } catch (e) { /* ignore */ }
      if (o.casing) { try { o.casing.setMap(null); } catch (e) { /* ignore */ } }
    });
    state.overlays = [];
    state.markers.forEach(function (m) {
      try { m.setMap(null); } catch (e) { /* ignore */ }
    });
    state.markers = [];
  }

  function drawRoutes(routes) {
    clearMapOverlays();
    if (!state.map) return;
    const bounds = new google.maps.LatLngBounds();
    let hasPoints = false;

    routes.forEach(function (route, idx) {
      if (!route.path || !route.path.length) {
        state.overlays.push({ line: { setMap: function () {}, setOptions: function () {} }, casing: null });
        return;
      }
      route.path.forEach(function (p) { bounds.extend(p); hasPoints = true; });
      const casing = new google.maps.Polyline({
        path: route.path,
        map: null,
        clickable: false,
        strokeColor: COLORS.selectedCasing,
        strokeOpacity: 1,
        strokeWeight: 10,
        zIndex: 9
      });
      const line = new google.maps.Polyline({
        path: route.path,
        map: state.map,
        clickable: true,
        strokeColor: COLORS.alt,
        strokeOpacity: 0.85,
        strokeWeight: 5,
        zIndex: 1
      });
      line.addListener("click", function () { selectRoute(idx, true); });
      state.overlays.push({ line: line, casing: casing });
    });

    // Origin/destination markers from the fastest route's geometry.
    const ref = routes.find(function (r) { return r.path && r.path.length; });
    const Marker = state.MarkerCtor;
    if (ref && Marker) {
      try {
        const start = ref.path[0];
        const end = ref.path[ref.path.length - 1];
        state.markers.push(new Marker({
          position: start,
          map: state.map,
          label: { text: "A", color: "#ffffff", fontWeight: "700" },
          title: "Start",
          zIndex: 20
        }));
        state.markers.push(new Marker({
          position: end,
          map: state.map,
          label: { text: "B", color: "#ffffff", fontWeight: "700" },
          title: "Destination",
          zIndex: 21
        }));
      } catch (e) { /* markers are non-essential */ }
    }

    if (hasPoints) {
      try {
        state.map.fitBounds(bounds, 48);
      } catch (e) {
        state.map.fitBounds(bounds);
      }
    }
  }

  function styleOverlays() {
    state.overlays.forEach(function (o, idx) {
      const selected = idx === state.selectedIndex;
      try {
        o.line.setOptions(selected
          ? { strokeColor: COLORS.selected, strokeOpacity: 1, strokeWeight: 7, zIndex: 10 }
          : { strokeColor: COLORS.alt, strokeOpacity: 0.85, strokeWeight: 5, zIndex: 1 });
        if (o.casing) o.casing.setMap(selected ? state.map : null);
      } catch (e) { /* ignore */ }
    });
  }

  /* ---------------- Results rendering ---------------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderResults(routes, departDate) {
    const list = dom.routeList;
    list.textContent = "";
    const fastest = routes[0];

    routes.forEach(function (route, idx) {
      const li = el("li", "route-item");
      const btn = el("button", "route-card" + (idx === 0 ? " is-fastest" : ""));
      btn.type = "button";
      btn.dataset.index = String(idx);

      const top = el("div", "route-top");
      const badge = el("span", "badge" + (idx === 0 ? " badge-fastest" : ""), idx === 0 ? "Fastest" : "Alternative " + idx);
      top.appendChild(badge);
      if (idx > 0) {
        top.appendChild(el("span", "route-diff", formatDiff(route.durationSec - fastest.durationSec)));
      }
      btn.appendChild(top);

      const main = el("div", "route-main");
      main.appendChild(el("span", "route-time", formatDuration(route.durationSec)));
      main.appendChild(el("span", "route-distance", formatKm(route.distanceMeters)));
      btn.appendChild(main);

      if (route.description) {
        btn.appendChild(el("p", "route-desc", "via " + route.description));
      }

      if (isFinite(route.staticSec)) {
        const delay = route.durationSec - route.staticSec;
        let txt = "Typically " + formatDuration(route.staticSec) + " without traffic";
        if (isFinite(delay) && delay >= 60) txt += " · " + formatDiff(delay).replace("+", "+") + " traffic delay";
        btn.appendChild(el("p", "route-static", txt));
      }

      if (route.warnings.length) {
        const ul = el("ul", "route-warnings");
        route.warnings.forEach(function (w) {
          ul.appendChild(el("li", null, w));
        });
        btn.appendChild(ul);
      }

      const parts = [
        idx === 0 ? "Fastest route" : "Alternative " + idx,
        formatDuration(route.durationSec),
        formatKm(route.distanceMeters)
      ];
      if (idx > 0) parts.push(formatDiff(route.durationSec - fastest.durationSec) + " versus fastest");
      if (route.description) parts.push("via " + route.description);
      if (route.warnings.length) parts.push("Warnings: " + route.warnings.join(", "));
      btn.setAttribute("aria-label", parts.join(", "));

      btn.addEventListener("click", function () { selectRoute(idx, false); });
      li.appendChild(btn);
      list.appendChild(li);
    });

    const count = routes.length;
    const when = departDate ? "Leaving " + formatTimeOfDay(departDate) : "Leaving now";
    dom.resultsSummary.textContent =
      count + (count === 1 ? " route" : " routes") + " · fastest " + formatDuration(fastest.durationSec) + " · " + when;

    dom.results.hidden = false;
    dom.openGmaps.hidden = false;
  }

  function selectRoute(idx, fromMap) {
    if (idx < 0 || idx >= state.routes.length) return;
    state.selectedIndex = idx;
    const cards = dom.routeList.querySelectorAll(".route-card");
    cards.forEach(function (card, i) {
      const sel = i === idx;
      card.classList.toggle("is-selected", sel);
      card.setAttribute("aria-pressed", sel ? "true" : "false");
    });
    styleOverlays();
    updateMapsLink();
    if (fromMap && cards[idx] && !isMobileLayout()) {
      try {
        cards[idx].scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" });
      } catch (e) { /* ignore */ }
    }
  }

  /* ---------------- Google Maps link ---------------- */

  function endpointUrlValue(ep) {
    if (ep.isCurrentLocation && ep.location) {
      return ep.location.lat.toFixed(6) + "," + ep.location.lng.toFixed(6);
    }
    if (ep.label || ep.text) return ep.label || ep.text;
    if (ep.location) return ep.location.lat.toFixed(6) + "," + ep.location.lng.toFixed(6);
    return "";
  }

  function buildMapsUrl(origin, destination, via) {
    const parts = ["api=1"];
    parts.push("origin=" + encodeURIComponent(endpointUrlValue(origin)));
    if (origin.placeId && !origin.isCurrentLocation) {
      parts.push("origin_place_id=" + encodeURIComponent(origin.placeId));
    }
    parts.push("destination=" + encodeURIComponent(endpointUrlValue(destination)));
    if (destination.placeId) {
      parts.push("destination_place_id=" + encodeURIComponent(destination.placeId));
    }
    parts.push("travelmode=driving");
    if (via) {
      parts.push("waypoints=" + encodeURIComponent(via.lat.toFixed(6) + "," + via.lng.toFixed(6)));
    }
    return "https://www.google.com/maps/dir/?" + parts.join("&");
  }

  function updateMapsLink() {
    if (!state.lastOrigin || !state.lastDestination) return;
    const route = state.routes[state.selectedIndex];
    let via = null;
    // For alternatives, pass a via point from the middle of the route so Google Maps follows it.
    if (state.selectedIndex > 0 && route && route.path && route.path.length > 2) {
      via = toLatLngLiteral(route.path[Math.floor(route.path.length / 2)]);
    }
    dom.openGmaps.href = buildMapsUrl(state.lastOrigin, state.lastDestination, via);
    dom.openGmaps.setAttribute(
      "aria-label",
      "Open " + (state.selectedIndex === 0 ? "fastest route" : "alternative " + state.selectedIndex) + " in Google Maps (opens in a new tab)"
    );
  }

  /* ---------------- Form submit ---------------- */

  async function onFind(event) {
    if (event) event.preventDefault();
    if (state.busy) return;
    hideError();

    if (!state.ready) {
      showError("The map is still loading. Please wait a moment and try again.");
      return;
    }

    // Wait for any in-flight place detail lookups.
    const pendings = [state.from.pending, state.to.pending].filter(Boolean);
    if (pendings.length) {
      setBusy(true);
      try {
        await Promise.all(pendings.map(function (p) { return p.catch(function () {}); }));
      } finally {
        setBusy(false);
      }
    }

    const origin = resolveEndpoint("from");
    if (!origin) {
      showError("Enter a starting point, or tap “Use my location”.");
      focusAutocomplete(state.fromEl);
      return;
    }
    const destination = resolveEndpoint("to");
    if (!destination) {
      showError("Enter a destination.");
      focusAutocomplete(state.toEl);
      return;
    }
    if (origin.placeId && destination.placeId && origin.placeId === destination.placeId) {
      showError("Start and destination are the same place.");
      return;
    }

    const depart = readDepartureTime();
    if (!depart.ok) {
      showError(depart.message);
      if (dom.depart) dom.depart.focus();
      return;
    }

    const body = buildRoutesRequest(origin, destination, {
      avoidTolls: dom.avoidTolls.checked,
      avoidHighways: dom.avoidHighways.checked,
      departureTime: depart.departureTime
    });

    setBusy(true);
    try {
      const raw = await fetchRoutes(body);
      const routes = normalizeRoutes(raw);
      if (!routes.length) throw userError("No driving route found between these places.");
      state.routes = routes;
      state.selectedIndex = 0;
      state.lastOrigin = origin;
      state.lastDestination = destination;
      drawRoutes(routes);
      renderResults(routes, depart.date || null);
      selectRoute(0, false);

      if (isMobileLayout()) {
        requestAnimationFrame(function () {
          try {
            dom.results.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
          } catch (e) { /* ignore */ }
        });
      }
    } catch (err) {
      if (err && err.superseded) return;
      showError((err && err.userMessage) || "Something went wrong while finding routes. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  function focusAutocomplete(elRef) {
    try { if (elRef && typeof elRef.focus === "function") elRef.focus(); } catch (e) { /* ignore */ }
  }

  /* ---------------- Init ---------------- */

  function cacheDom() {
    dom.form = $("route-form");
    dom.fromBox = $("from-box");
    dom.toBox = $("to-box");
    dom.fromStatus = $("from-status");
    dom.locBtn = $("use-location");
    dom.depart = $("depart");
    dom.avoidTolls = $("avoid-tolls");
    dom.avoidHighways = $("avoid-highways");
    dom.findBtn = $("find-btn");
    dom.error = $("error");
    dom.map = $("map");
    dom.results = $("results");
    dom.routeList = $("route-list");
    dom.resultsSummary = $("results-summary");
    dom.openGmaps = $("open-gmaps");
  }

  function bindEvents() {
    dom.form.addEventListener("submit", onFind);
    dom.locBtn.addEventListener("click", useMyLocation);
    if (dom.depart) {
      const refreshMin = function () {
        try { dom.depart.min = toLocalInputValue(new Date()); } catch (e) { /* ignore */ }
      };
      refreshMin();
      dom.depart.addEventListener("focus", refreshMin);
      dom.depart.addEventListener("change", hideError);
    }
  }

  // Called by the Maps JS API if the key is rejected.
  window.gm_authFailure = function () {
    showError("Google Maps rejected the API key. The key may not allow this website, or the required APIs aren't enabled.");
  };

  async function init() {
    cacheDom();
    bindEvents();

    if (!window.google || !google.maps || typeof google.maps.importLibrary !== "function") {
      showError("Google Maps couldn't load. Check your connection and reload the page.");
      return;
    }

    let mapsLib, placesLib, markerLib;
    try {
      const libs = await Promise.all([
        google.maps.importLibrary("maps"),
        google.maps.importLibrary("places"),
        google.maps.importLibrary("geometry")
      ]);
      mapsLib = libs[0];
      placesLib = libs[1];
    } catch (e) {
      showError("Google Maps couldn't load. Check your connection and reload the page.");
      return;
    }
    try {
      markerLib = await google.maps.importLibrary("marker");
    } catch (e) {
      markerLib = null;
    }
    state.MarkerCtor = (markerLib && markerLib.Marker) || google.maps.Marker || null;

    try {
      state.map = new mapsLib.Map(dom.map, {
        center: GTA_CENTER,
        zoom: 10,
        disableDefaultUI: true,
        zoomControl: true,
        gestureHandling: "greedy",
        clickableIcons: false
      });
    } catch (e) {
      showError("The map couldn't be displayed. Please reload the page.");
    }

    const PAE = placesLib && placesLib.PlaceAutocompleteElement;
    if (typeof PAE !== "function") {
      showError("Address suggestions aren't available in this browser. Please reload, or try a different browser.");
      return;
    }
    try {
      state.fromEl = createAutocomplete(PAE, dom.fromBox, "from", "Start address or place", "From");
      state.toEl = createAutocomplete(PAE, dom.toBox, "to", "Destination address or place", "To");
    } catch (e) {
      showError("Address suggestions couldn't load (Google Places API). Please reload the page.");
      return;
    }

    state.ready = true;
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

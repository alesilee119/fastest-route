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
    "routes.warnings",
    "routes.legs.duration",
    "routes.legs.staticDuration",
    "routes.legs.distanceMeters",
    "routes.legs.endLocation"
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
    stops: [],
    keepStops: false,
    lastDepart: null,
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
      // Ignore input events caused by setting the text programmatically (chips, swap, recents).
      if (field.programmaticText != null) {
        if (readElementText(el, event) === field.programmaticText) return;
        field.programmaticText = null; // user typed something different
      }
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
        text: s.text || s.label || field.text || "",
        label: s.label || s.text || field.text || "",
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
    if (opts.intermediates && opts.intermediates.length) {
      body.intermediates = opts.intermediates.map(stopToWaypoint);
      body.computeAlternativeRoutes = false; // alternatives aren't returned with waypoints
    }
    return body;
  }

  function stopToWaypoint(stop) {
    return endpointToWaypoint(stop);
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
        path: path,
        encodedPolyline: (r.polyline && r.polyline.encodedPolyline) || "",
        legs: (Array.isArray(r.legs) ? r.legs : []).map(function (lg) {
          lg = lg || {};
          const endLL = lg.endLocation && lg.endLocation.latLng
            ? { lat: lg.endLocation.latLng.latitude, lng: lg.endLocation.latLng.longitude } : null;
          return {
            durationSec: parseDurationSeconds(lg.duration),
            staticSec: parseDurationSeconds(lg.staticDuration),
            distanceMeters: typeof lg.distanceMeters === "number" ? lg.distanceMeters : NaN,
            endLocation: endLL
          };
        })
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
      try {
        if (typeof m.setMap === "function") m.setMap(null);
        else m.map = null;
      } catch (e) { /* ignore */ }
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
    if (ref) {
      const start = ref.path[0];
      const end = ref.path[ref.path.length - 1];
      let advanced = false;
      if (state.AdvancedMarker && state.PinElement) {
        try {
          const pinA = new state.PinElement({ glyphText: "A", glyphColor: "#ffffff", background: "#34a853", borderColor: "#1e7e34" });
          const pinB = new state.PinElement({ glyphText: "B", glyphColor: "#ffffff", background: "#ea4335", borderColor: "#b3261e" });
          state.markers.push(new state.AdvancedMarker({ position: start, map: state.map, content: pinA instanceof Node ? pinA : pinA.element, title: "Start", zIndex: 20 }));
          state.markers.push(new state.AdvancedMarker({ position: end, map: state.map, content: pinB instanceof Node ? pinB : pinB.element, title: "Destination", zIndex: 21 }));
          advanced = true;
        } catch (e) {
          advanced = false;
        }
      }
      const Marker = state.MarkerCtor;
      if (!advanced && Marker) {
        try {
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
    }

    // Numbered stop markers (1..n) at the end of each intermediate leg.
    const selected = routes[state.selectedIndex] && routes[state.selectedIndex].legs ? routes[state.selectedIndex] : ref;
    if (selected && selected.legs && selected.legs.length > 1 && state.stops.length) {
      const nStops = Math.min(state.stops.length, selected.legs.length - 1);
      for (let k = 0; k < nStops; k++) {
        const st = state.stops[k] || {};
        const pos = (st.location && isFinite(st.location.lat)) ? st.location : selected.legs[k].endLocation;
        if (!pos) continue;
        try {
          const content = document.createElement("div");
          content.className = "route-stop-pin";
          content.textContent = String(k + 1);
          if (state.AdvancedMarker) {
            state.markers.push(new state.AdvancedMarker({
              position: pos, map: state.map, content: content,
              title: "Stop " + (k + 1) + (st.name ? ": " + st.name : ""), zIndex: 18
            }));
          } else if (state.MarkerCtor) {
            state.markers.push(new state.MarkerCtor({
              position: pos, map: state.map,
              label: { text: String(k + 1), color: "#ffffff", fontWeight: "700" },
              title: "Stop " + (k + 1), zIndex: 18
            }));
          }
        } catch (e) { /* markers optional */ }
      }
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

  function renderResults(routes, departDate, arriveBy) {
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
        const diffSec = route.durationSec - fastest.durationSec;
        const sameMinute = displayedMinutes(route.durationSec) === displayedMinutes(fastest.durationSec);
        top.appendChild(el("span", "route-diff", sameMinute ? formatDiffPrecise(diffSec) : formatDiff(diffSec)));
      }
      btn.appendChild(top);

      const main = el("div", "route-main");
      main.appendChild(el("span", "route-time", formatDuration(route.durationSec)));
      main.appendChild(el("span", "route-distance", formatKm(route.distanceMeters)));
      btn.appendChild(main);

      if (route.description) {
        btn.appendChild(el("p", "route-desc", "via " + route.description));
      }

      if (route.legs && route.legs.length > 1 && state.stops.length) {
        const legsList = el("ol", "route-legs");
        const points = [shortName(endpointName(state.lastOrigin || {}))]
          .concat(state.stops.map(function (st, i) { return shortName(st.name || endpointName(st)); }))
          .concat([shortName(endpointName(state.lastDestination || {}))]);
        route.legs.forEach(function (lg, i) {
          const li2 = el("li", "route-leg");
          li2.appendChild(el("span", "route-leg-num", String(i + 1)));
          const from = points[i] || "";
          const to = points[i + 1] || "";
          li2.appendChild(el("span", "route-leg-name", from && to ? from + " → " + to : "Leg " + (i + 1)));
          const t = isFinite(lg.durationSec) ? formatDuration(lg.durationSec) : "";
          const km = isFinite(lg.distanceMeters) ? " · " + formatKm(lg.distanceMeters) : "";
          li2.appendChild(el("span", "route-leg-time", t + km));
          legsList.appendChild(li2);
        });
        btn.appendChild(legsList);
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
    const when = arriveBy ? "Leaving now · arrive by " + formatTimeOfDay(arriveBy)
      : (departDate ? "Leaving " + formatTimeOfDay(departDate) : "Leaving now");
    dom.resultsSummary.textContent =
      count + (count === 1 ? " route" : " routes") + " · fastest " + formatDuration(fastest.durationSec) + " · " + when;

    dom.results.hidden = false;
    dom.openGmaps.hidden = false;
  }

  function selectRoute(idx, fromMap) {
    if (idx < 0 || idx >= state.routes.length) return;
    const changed = state.selectedIndex !== idx;
    state.selectedIndex = idx;
    const cards = dom.routeList.querySelectorAll(".route-card");
    cards.forEach(function (card, i) {
      const sel = i === idx;
      card.classList.toggle("is-selected", sel);
      card.setAttribute("aria-pressed", sel ? "true" : "false");
    });
    styleOverlays();
    updateMapsLink();
    if (changed) onSelectedRouteChangedExtras();
    if (fromMap && cards[idx] && !isMobileLayout()) {
      try {
        cards[idx].scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" });
      } catch (e) { /* ignore */ }
    }
  }

  /* ---------------- Google Maps link ---------------- */

  function endpointUrlValue(ep) {
    if (!ep.placeId && ep.location) {
      return ep.location.lat.toFixed(6) + "," + ep.location.lng.toFixed(6);
    }
    if (ep.isCurrentLocation && ep.location) {
      return ep.location.lat.toFixed(6) + "," + ep.location.lng.toFixed(6);
    }
    if (ep.label || ep.text) return ep.label || ep.text;
    if (ep.location) return ep.location.lat.toFixed(6) + "," + ep.location.lng.toFixed(6);
    return "";
  }

  function buildMapsUrl(origin, destination, via, stops) {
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
    if (stops && stops.length) {
      parts.push("waypoints=" + stops.map(function (st) {
        return encodeURIComponent(endpointUrlValue(st));
      }).join("%7C"));
      if (stops.every(function (st) { return !!st.placeId; })) {
        parts.push("waypoint_place_ids=" + stops.map(function (st) { return encodeURIComponent(st.placeId); }).join("%7C"));
      }
    } else if (via) {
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
    dom.openGmaps.href = buildMapsUrl(state.lastOrigin, state.lastDestination, via, state.stops);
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

    let depart;
    let arriveBy = null;
    if (x.timeMode === "arrive") {
      const ab = readArriveBy();
      if (!ab.ok) {
        showError(ab.message);
        if (dom.depart) dom.depart.focus();
        return;
      }
      arriveBy = ab.date;
      depart = { ok: true }; // routes shown are for leaving now
    } else {
      depart = readDepartureTime();
      if (!depart.ok) {
        showError(depart.message);
        if (dom.depart) dom.depart.focus();
        return;
      }
    }

    // Stops come from the stop inputs between From and To (kept across searches).
    const stopCheck = collectStopsFromInputs();
    if (!stopCheck.ok) {
      showError(stopCheck.message);
      return;
    }
    const body = buildRoutesRequest(origin, destination, {
      avoidTolls: dom.avoidTolls.checked,
      avoidHighways: dom.avoidHighways.checked,
      departureTime: depart.departureTime,
      intermediates: state.stops
    });
    state.lastDepart = { departureTime: depart.departureTime || null, date: depart.date || null, arriveBy: arriveBy || null };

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
      renderResults(routes, depart.date || null, arriveBy);
      selectRoute(0, false);
      recordRecentTrip(origin, destination, state.stops);
      renderStopBanner();
      onRouteComputedExtras();
      runLeaveComparison({
        origin: origin,
        destination: destination,
        departDate: depart.date || null,
        arriveBy: arriveBy,
        baseDurationSec: routes[0].durationSec,
        baseIsNow: !depart.date
      });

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


  /* ================= v2: favourites, recents, leave-time, PWA ================= */

  const STORE_FAVS = "fastestRoute.favourites.v1";
  const STORE_RECENTS = "fastestRoute.recents.v1";
  const STORE_INSTALL_HINT = "fastestRoute.installHintDismissed.v1";
  const PRESET_LABELS = ["Home", "Office", "Soccer field"];
  const MAX_RECENTS = 5;
  const LEAVE_OFFSETS_MIN = [0, 15, 30, 45, 60, 90, 120];
  const COMPARE_FIELD_MASK = "routes.duration,routes.distanceMeters,routes.description";

  const x = {
    favourites: [],
    recents: [],
    timeMode: "leave", // "leave" | "arrive"
    sheet: { editingId: null, label: "", source: null, search: null, searchSeq: 0, location: null },
    searchEl: null,
    compareSeq: 0
  };

  /* ---------------- Storage ---------------- */

  function loadJSON(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      const val = JSON.parse(raw);
      return val == null ? fallback : val;
    } catch (e) {
      return fallback;
    }
  }

  function saveJSON(key, val) {
    try {
      window.localStorage.setItem(key, JSON.stringify(val));
      return true;
    } catch (e) {
      return false;
    }
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function cleanEndpoint(ep) {
    if (!ep || typeof ep !== "object") return null;
    const loc = ep.location && isFinite(ep.location.lat) && isFinite(ep.location.lng)
      ? { lat: Number(ep.location.lat), lng: Number(ep.location.lng) } : null;
    const out = {
      placeId: typeof ep.placeId === "string" && ep.placeId ? ep.placeId : null,
      location: loc,
      text: typeof ep.text === "string" ? ep.text : "",
      label: typeof ep.label === "string" ? ep.label : "",
      isCurrentLocation: !!ep.isCurrentLocation
    };
    if (!out.placeId && !out.location && !out.text) return null;
    return out;
  }

  function endpointName(ep) {
    if (!ep) return "";
    if (ep.isCurrentLocation) return "My location";
    return ep.label || ep.text || (ep.location ? ep.location.lat.toFixed(4) + ", " + ep.location.lng.toFixed(4) : "");
  }

  function endpointKey(ep) {
    if (!ep) return "";
    if (ep.placeId) return "p:" + ep.placeId;
    if (ep.location) return "l:" + ep.location.lat.toFixed(4) + "," + ep.location.lng.toFixed(4);
    return "t:" + (ep.text || "").trim().toLowerCase();
  }

  function loadStores() {
    const favs = loadJSON(STORE_FAVS, []);
    x.favourites = Array.isArray(favs) ? favs.filter(function (f) {
      return f && typeof f.id === "string" && typeof f.label === "string" && cleanEndpoint(f.place);
    }).map(function (f) {
      f.place = cleanEndpoint(f.place);
      return f;
    }) : [];
    const rec = loadJSON(STORE_RECENTS, []);
    x.recents = Array.isArray(rec) ? rec.filter(function (r) {
      return r && cleanEndpoint(r.origin) && cleanEndpoint(r.destination);
    }).map(function (r) {
      r.origin = cleanEndpoint(r.origin);
      r.destination = cleanEndpoint(r.destination);
      return r;
    }).slice(0, MAX_RECENTS) : [];
  }

  /* ---------------- Icons ---------------- */

  const FAV_ICONS = {
    home: '<path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" fill="currentColor"/>',
    office: '<path d="M5 21V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v5h3a1 1 0 0 1 1 1v11h-5v-4h-4v4zm3-14h2V5H8zm4 0h2V5h-2zM8 11h2V9H8zm4 0h2V9h-2zm0 4h2v-2h-2zm-4 0h2v-2H8z" fill="currentColor"/>',
    soccer: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5l3.3 2.4-1.3 3.9h-4L8.7 9.9z" fill="currentColor"/><path d="M12 3v4.5M15.3 9.9l4.2-1.4M14 13.8l2.6 3.6M10 13.8l-2.6 3.6M8.7 9.9L4.5 8.5" stroke="currentColor" stroke-width="1.6" fill="none"/>',
    star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.9l-5.3 2.8 1.1-5.9L3.5 9.7l5.9-.8z" fill="currentColor"/>',
    pin: '<path d="M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" fill="currentColor"/>'
  };

  function favIconKey(label) {
    const l = (label || "").toLowerCase();
    if (/\bhome|house\b/.test(l)) return "home";
    if (/office|work/.test(l)) return "office";
    if (/soccer|football|field|club|arena|gym/.test(l)) return "soccer";
    return "star";
  }

  function iconSvg(key, size) {
    const s = size || 18;
    return '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" aria-hidden="true" focusable="false">' +
      (FAV_ICONS[key] || FAV_ICONS.star) + "</svg>";
  }

  /* ---------------- Applying an endpoint to a field ---------------- */

  function applyEndpointToField(which, ep, displayText) {
    const field = state[which];
    const elRef = which === "from" ? state.fromEl : state.toEl;
    field.seq++;
    field.pending = null;
    // Keep the real place (even a text-only address) as the selection; the input may show a favourite label.
    field.selection = {
      placeId: ep.placeId || null,
      location: ep.location ? { lat: ep.location.lat, lng: ep.location.lng } : null,
      label: ep.label || ep.text || "",
      text: ep.text || ep.label || "",
      isCurrentLocation: !!ep.isCurrentLocation
    };
    const text = displayText || endpointName(ep);
    field.text = text;
    field.programmaticText = text;
    if (elRef) setElementText(elRef, text);
    if (which === "from") setFromStatus("");
  }

  function swapEndpoints() {
    hideError();
    const a = resolveEndpoint("from");
    const b = resolveEndpoint("to");
    const aText = a ? (readElementText(state.fromEl, null) || endpointName(a)) : "";
    const bText = b ? (readElementText(state.toEl, null) || endpointName(b)) : "";
    if (b) applyEndpointToField("from", b, bText); else clearField("from");
    if (a) applyEndpointToField("to", a, aText); else clearField("to");
    if (state.stopFields.length) restoreStopFields(snapshotStopFields().reverse());
    const btn = $("swap-btn");
    if (btn) {
      btn.classList.remove("spin-once");
      void btn.offsetWidth;
      btn.classList.add("spin-once");
    }
  }

  function clearField(which) {
    const field = state[which];
    field.seq++;
    field.pending = null;
    field.selection = null;
    field.text = "";
    const elRef = which === "from" ? state.fromEl : state.toEl;
    if (elRef) setElementText(elRef, "");
    if (which === "from") setFromStatus("");
  }

  /* ---------------- Favourites UI ---------------- */

  function renderFavChips() {
    ["from", "to"].forEach(function (which) {
      const row = $(which + "-chips");
      if (!row) return;
      row.textContent = "";
      const savedLabels = x.favourites.map(function (f) { return f.label.toLowerCase(); });

      x.favourites.forEach(function (fav) {
        const chip = el("button", "fav-chip");
        chip.type = "button";
        chip.innerHTML = iconSvg(favIconKey(fav.label), 16);
        chip.appendChild(el("span", "fav-chip-text", fav.label));
        chip.setAttribute("aria-label", "Use " + fav.label + " as " + (which === "from" ? "start" : "destination") + ": " + endpointName(fav.place));
        chip.addEventListener("click", function () {
          hideError();
          applyEndpointToField(which, fav.place, fav.label);
        });
        row.appendChild(chip);
      });

      PRESET_LABELS.forEach(function (label) {
        if (savedLabels.indexOf(label.toLowerCase()) !== -1) return;
        const chip = el("button", "fav-chip is-unset");
        chip.type = "button";
        chip.innerHTML = iconSvg(favIconKey(label), 16);
        chip.appendChild(el("span", "fav-chip-text", "Set " + label));
        chip.setAttribute("aria-label", "Save a place as " + label);
        chip.addEventListener("click", function () { openFavSheet(null, label, which); });
        row.appendChild(chip);
      });
      row.hidden = row.children.length === 0;
    });
  }

  function renderFavList() {
    const list = $("fav-list");
    if (!list) return;
    list.textContent = "";
    if (!x.favourites.length) {
      const li = el("li", "ios-empty", "No favourites yet. Tap “+ Add”, or a “Set Home / Office / Soccer field” chip, to save places you use often.");
      list.appendChild(li);
      return;
    }
    x.favourites.forEach(function (fav) {
      const li = el("li", "ios-row");
      const icon = el("span", "row-icon");
      icon.innerHTML = iconSvg(favIconKey(fav.label), 20);
      li.appendChild(icon);

      const text = el("div", "row-text");
      text.appendChild(el("span", "row-title", fav.label));
      text.appendChild(el("span", "row-sub", endpointName(fav.place)));
      li.appendChild(text);

      const actions = el("div", "row-actions");
      const bFrom = el("button", "mini-btn", "From");
      bFrom.type = "button";
      bFrom.setAttribute("aria-label", "Use " + fav.label + " as start");
      bFrom.addEventListener("click", function () { hideError(); applyEndpointToField("from", fav.place, fav.label); scrollToForm(); });
      const bTo = el("button", "mini-btn", "To");
      bTo.type = "button";
      bTo.setAttribute("aria-label", "Use " + fav.label + " as destination");
      bTo.addEventListener("click", function () { hideError(); applyEndpointToField("to", fav.place, fav.label); scrollToForm(); });
      const bEdit = el("button", "mini-btn mini-btn-plain", "Edit");
      bEdit.type = "button";
      bEdit.setAttribute("aria-label", "Edit " + fav.label);
      bEdit.addEventListener("click", function () { openFavSheet(fav.id); });
      actions.appendChild(bFrom);
      actions.appendChild(bTo);
      actions.appendChild(bEdit);
      li.appendChild(actions);
      list.appendChild(li);
    });
  }

  function scrollToForm() {
    try {
      dom.form.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
    } catch (e) { /* ignore */ }
  }

  /* ---------------- Favourite sheet ---------------- */

  function setSheetError(msg) {
    const e = $("fav-sheet-error");
    if (!e) return;
    e.textContent = msg || "";
    e.hidden = !msg;
  }

  function renderLabelChoices() {
    const box = $("fav-label-choices");
    if (!box) return;
    box.textContent = "";
    PRESET_LABELS.forEach(function (label) {
      const b = el("button", "label-choice", label);
      b.type = "button";
      b.setAttribute("role", "radio");
      const active = x.sheet.label.toLowerCase() === label.toLowerCase();
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-checked", active ? "true" : "false");
      b.addEventListener("click", function () {
        x.sheet.label = label;
        const custom = $("fav-custom-label");
        if (custom) custom.value = "";
        renderLabelChoices();
      });
      box.appendChild(b);
    });
  }

  function fieldSummary(which) {
    const ep = resolveEndpoint(which);
    if (!ep) return "Empty";
    return endpointName(ep) || "Empty";
  }

  function setSheetSource(source) {
    x.sheet.source = source;
    ["from", "to", "location", "keep"].forEach(function (s) {
      const b = $("fav-src-" + s);
      if (!b) return;
      const active = s === source;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-checked", active ? "true" : "false");
    });
    setSheetError("");
  }

  function refreshSourceSubs() {
    const f = $("fav-src-from-sub");
    const t = $("fav-src-to-sub");
    if (f) f.textContent = fieldSummary("from");
    if (t) t.textContent = fieldSummary("to");
    const l = $("fav-src-location-sub");
    if (l && !x.sheet.location) l.textContent = "Tap to use GPS";
  }

  function openFavSheet(editId, presetLabel, preferWhich) {
    const sheet = $("fav-sheet");
    if (!sheet) return;
    const editing = editId ? x.favourites.find(function (f) { return f.id === editId; }) : null;
    x.sheet.editingId = editing ? editing.id : null;
    x.sheet.search = null;
    x.sheet.location = null;
    x.sheet.label = editing ? editing.label : (presetLabel || "");
    $("fav-sheet-title").textContent = editing ? "Edit favourite" : "Save favourite";
    const custom = $("fav-custom-label");
    const isPreset = PRESET_LABELS.some(function (p) { return p.toLowerCase() === x.sheet.label.toLowerCase(); });
    custom.value = x.sheet.label && !isPreset ? x.sheet.label : "";
    renderLabelChoices();

    const keepBtn = $("fav-src-keep");
    keepBtn.hidden = !editing;
    $("fav-src-keep-sub").textContent = editing ? endpointName(editing.place) : "";
    $("fav-src-location-sub").textContent = "Tap to use GPS";
    refreshSourceSubs();

    if (editing) {
      setSheetSource("keep");
    } else {
      const fromEp = resolveEndpoint("from");
      const toEp = resolveEndpoint("to");
      if (preferWhich === "to" && toEp) setSheetSource("to");
      else if (preferWhich === "from" && fromEp) setSheetSource("from");
      else if (fromEp) setSheetSource("from");
      else if (toEp) setSheetSource("to");
      else setSheetSource("location");
    }
    if (x.searchEl) setElementText(x.searchEl, "");
    $("fav-delete").hidden = !editing;
    $("fav-save").textContent = editing ? "Save changes" : "Save";
    setSheetError("");
    sheet.hidden = false;
    document.body.classList.add("sheet-open");
  }

  function closeFavSheet() {
    const sheet = $("fav-sheet");
    if (sheet) sheet.hidden = true;
    document.body.classList.remove("sheet-open");
  }

  function getPositionPromise() {
    return new Promise(function (resolve, reject) {
      if (!("geolocation" in navigator)) {
        reject(userError("Location isn't supported on this device."));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          const c = pos && pos.coords;
          if (!c || !isFinite(c.latitude) || !isFinite(c.longitude)) {
            reject(userError("Your location is unavailable right now."));
            return;
          }
          resolve({ lat: c.latitude, lng: c.longitude });
        },
        function (err) {
          if (err && err.code === 1) reject(userError("Location permission was denied. Allow location access for this site, or choose another place."));
          else reject(userError("Your location is unavailable right now. Try again or choose another place."));
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
      );
    });
  }

  async function resolveSheetPlace() {
    const src = x.sheet.source;
    if (src === "keep") {
      const editing = x.favourites.find(function (f) { return f.id === x.sheet.editingId; });
      if (editing) return cleanEndpoint(editing.place);
      throw userError("Choose a place to save.");
    }
    if (src === "from" || src === "to") {
      const pend = state[src].pending;
      if (pend) { try { await pend; } catch (e) { /* ignore */ } }
      const ep = resolveEndpoint(src);
      if (!ep) throw userError("The " + (src === "from" ? "From" : "To") + " field is empty. Choose another place.");
      return cleanEndpoint(ep);
    }
    if (src === "location") {
      let loc = x.sheet.location;
      if (!loc) {
        $("fav-src-location-sub").textContent = "Locating…";
        try {
          loc = await getPositionPromise();
        } finally {
          if (!x.sheet.location) $("fav-src-location-sub").textContent = "Tap to use GPS";
        }
        x.sheet.location = loc;
      }
      $("fav-src-location-sub").textContent = loc.lat.toFixed(5) + ", " + loc.lng.toFixed(5);
      return { placeId: null, location: { lat: loc.lat, lng: loc.lng }, text: "Pinned location", label: "Pinned location", isCurrentLocation: false };
    }
    if (src === "search") {
      if (x.sheet.search) return cleanEndpoint(x.sheet.search);
      const typed = x.searchEl ? (readElementText(x.searchEl, null) || "").trim() : "";
      if (typed) return { placeId: null, location: null, text: typed, label: typed, isCurrentLocation: false };
      throw userError("Search for a place to save.");
    }
    throw userError("Choose a place to save.");
  }

  async function saveFavouriteFromSheet() {
    const custom = ($("fav-custom-label").value || "").trim();
    const label = custom || (x.sheet.label || "").trim();
    if (!label) {
      setSheetError("Choose a label or type a custom one.");
      return;
    }
    const saveBtn = $("fav-save");
    saveBtn.disabled = true;
    let place;
    try {
      place = await resolveSheetPlace();
    } catch (err) {
      setSheetError((err && err.userMessage) || "Couldn't get that place.");
      saveBtn.disabled = false;
      return;
    }
    saveBtn.disabled = false;
    if (!place) {
      setSheetError("Choose a place to save.");
      return;
    }
    const dup = x.favourites.find(function (f) {
      return f.id !== x.sheet.editingId && f.label.toLowerCase() === label.toLowerCase();
    });
    if (x.sheet.editingId) {
      const fav = x.favourites.find(function (f) { return f.id === x.sheet.editingId; });
      if (fav) {
        fav.label = label;
        fav.place = place;
      }
      if (dup) x.favourites = x.favourites.filter(function (f) { return f !== dup; });
    } else if (dup) {
      dup.place = place; // overwrite existing favourite with same label
    } else {
      x.favourites.push({ id: uid(), label: label, place: place });
    }
    saveJSON(STORE_FAVS, x.favourites);
    renderFavChips();
    renderFavList();
    closeFavSheet();
  }

  function deleteFavouriteFromSheet() {
    if (!x.sheet.editingId) return;
    x.favourites = x.favourites.filter(function (f) { return f.id !== x.sheet.editingId; });
    saveJSON(STORE_FAVS, x.favourites);
    renderFavChips();
    renderFavList();
    closeFavSheet();
  }

  function setupSearchAutocomplete(PlaceAutocompleteElement) {
    const box = $("fav-search-box");
    if (!box || typeof PlaceAutocompleteElement !== "function") return;
    let elRef;
    const options = { requestedRegion: "ca", locationBias: { center: GTA_CENTER, radius: BIAS_RADIUS_M } };
    try {
      elRef = new PlaceAutocompleteElement(options);
    } catch (e) {
      elRef = new PlaceAutocompleteElement({});
    }
    try { elRef.placeholder = "Or search for a place"; } catch (e) { /* ignore */ }
    elRef.id = "fav-search-autocomplete";
    elRef.setAttribute("aria-label", "Search for a place to save");
    elRef.classList.add("place-ac");
    box.appendChild(elRef);
    x.searchEl = elRef;

    elRef.addEventListener("gmp-select", async function (event) {
      try {
        const prediction = event && event.placePrediction;
        if (!prediction || typeof prediction.toPlace !== "function") return;
        const seq = ++x.sheet.searchSeq;
        const place = prediction.toPlace();
        await place.fetchFields({ fields: ["displayName", "formattedAddress", "location", "id"] });
        if (seq !== x.sheet.searchSeq) return;
        x.sheet.search = {
          placeId: place.id || null,
          location: toLatLngLiteral(place.location),
          label: place.formattedAddress || place.displayName || "",
          text: place.formattedAddress || place.displayName || "",
          isCurrentLocation: false
        };
        setSheetSource("search");
        elRef.classList.add("is-picked");
      } catch (e) {
        setSheetError("Couldn't load details for that place. Try again.");
      }
    });
    elRef.addEventListener("input", function () {
      x.sheet.searchSeq++;
      x.sheet.search = null;
    });
  }

  /* ---------------- Recent trips ---------------- */

  function displayNameFor(which, ep) {
    const elRef = which === "from" ? state.fromEl : state.toEl;
    const shown = (readElementText(elRef, null) || "").trim();
    if (shown && ep && !ep.isCurrentLocation) return shown;
    return endpointName(ep);
  }

  function recordRecentTrip(origin, destination, stops) {
    const o = cleanEndpoint(origin);
    const d = cleanEndpoint(destination);
    if (!o || !d) return;
    const stopList = (stops || []).map(function (st) {
      const c = cleanEndpoint(st);
      if (c && st.name) c.name = st.name;
      return c;
    }).filter(Boolean);
    const key = [endpointKey(o)].concat(stopList.map(endpointKey)).concat([endpointKey(d)]).join(">");
    x.recents = x.recents.filter(function (r) {
      const rs = Array.isArray(r.stops) ? r.stops : [];
      return [endpointKey(r.origin)].concat(rs.map(endpointKey)).concat([endpointKey(r.destination)]).join(">") !== key;
    });
    x.recents.unshift({
      id: uid(),
      origin: o,
      originName: displayNameFor("from", origin),
      destination: d,
      destinationName: displayNameFor("to", destination),
      stops: stopList,
      ts: Date.now()
    });
    x.recents = x.recents.slice(0, MAX_RECENTS);
    saveJSON(STORE_RECENTS, x.recents);
    renderRecents();
  }

  function shortName(name) {
    const s = String(name || "");
    const first = s.split(",")[0].trim();
    return first || s;
  }

  function formatWhen(ts) {
    try {
      const d = new Date(ts);
      const now = new Date();
      const sameDay = d.toDateString() === now.toDateString();
      const time = d.toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
      if (sameDay) return "Today " + time;
      return d.toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" }) + " " + time;
    } catch (e) {
      return "";
    }
  }

  function renderRecents() {
    const section = $("recents");
    const list = $("recent-list");
    if (!section || !list) return;
    list.textContent = "";
    section.hidden = x.recents.length === 0;
    x.recents.forEach(function (r) {
      const li = el("li", "ios-row");
      const btn = el("button", "row-button");
      btn.type = "button";
      const icon = el("span", "row-icon row-icon-muted");
      icon.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 4.5V9H9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      btn.appendChild(icon);
      const text = el("div", "row-text");
      const oName = r.originName || endpointName(r.origin);
      const dName = r.destinationName || endpointName(r.destination);
      const rStops = Array.isArray(r.stops) ? r.stops : [];
      const mid = rStops.map(function (st) { return shortName(st.name || endpointName(st)); });
      text.appendChild(el("span", "row-title", [shortName(oName)].concat(mid).concat([shortName(dName)]).join(" → ")));
      text.appendChild(el("span", "row-sub", formatWhen(r.ts)));
      btn.appendChild(text);
      btn.appendChild(el("span", "row-chevron", "›"));
      btn.setAttribute("aria-label", "Run trip again: " + oName + " to " + dName);
      btn.addEventListener("click", function () { rerunTrip(r); });
      li.appendChild(btn);
      list.appendChild(li);
    });
  }

  function rerunTrip(r) {
    hideError();
    applyEndpointToField("from", r.origin, r.originName || endpointName(r.origin));
    applyEndpointToField("to", r.destination, r.destinationName || endpointName(r.destination));
    setStopInputsFromList(Array.isArray(r.stops) ? r.stops : []);
    if (dom.depart) dom.depart.value = "";
    scrollToForm();
    onFind(null);
  }

  /* ---------------- Time mode: leave at / arrive by ---------------- */

  function setTimeMode(mode) {
    x.timeMode = mode === "arrive" ? "arrive" : "leave";
    [["mode-leave", "leave"], ["mode-arrive", "arrive"]].forEach(function (pair) {
      const b = $(pair[0]);
      if (!b) return;
      const active = pair[1] === x.timeMode;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-checked", active ? "true" : "false");
    });
    const hint = $("depart-hint");
    if (hint) {
      hint.textContent = x.timeMode === "arrive"
        ? "Pick when you need to arrive. We'll suggest the latest time to leave."
        : "Optional. Leave empty to use current traffic.";
    }
  }

  /** Arrive-by validation. Returns {ok, date?, message?} */
  function readArriveBy() {
    const raw = dom.depart ? dom.depart.value : "";
    if (!raw) return { ok: false, message: "Choose the time you need to arrive by." };
    const date = parseLocalDateTime(raw);
    if (!date) return { ok: false, message: "Please enter a valid arrival date and time." };
    if (date.getTime() - Date.now() < 60000) return { ok: false, message: "Arrival time must be in the future." };
    return { ok: true, date: date };
  }

  /* ---------------- Precise differences ---------------- */

  function formatPreciseDiff(sec) {
    if (!isFinite(sec)) return "";
    const s = Math.round(Math.abs(sec));
    if (s < 60) return s + " s";
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m < 60) return r ? m + " min " + r + " s" : m + " min";
    const h = Math.floor(m / 60);
    return h + " h " + pad2(m % 60) + " min";
  }

  function formatDiffPrecise(diffSec) {
    if (!isFinite(diffSec)) return "";
    if (Math.round(diffSec) <= 0) return "About the same";
    return "+" + formatPreciseDiff(diffSec);
  }

  function displayedMinutes(sec) {
    return Math.max(1, Math.round(sec / 60));
  }

  /* ---------------- Leave-time comparison ---------------- */

  async function compareFetch(body) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(function () { if (controller) controller.abort(); }, REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(ROUTES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": API_KEY,
          "X-Goog-FieldMask": COMPARE_FIELD_MASK
        },
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const routes = data && Array.isArray(data.routes) ? data.routes : [];
      let best = null;
      routes.forEach(function (r) {
        const d = parseDurationSeconds(r.duration);
        if (isFinite(d) && (!best || d < best.durationSec)) {
          best = { durationSec: d, description: r.description || "", distanceMeters: r.distanceMeters };
        }
      });
      if (!best) throw new Error("no route");
      return best;
    } finally {
      clearTimeout(timer);
    }
  }

  function compareBody(origin, destination, departMs, nowMs) {
    const opts = {
      avoidTolls: dom.avoidTolls.checked,
      avoidHighways: dom.avoidHighways.checked
    };
    if (departMs - nowMs > 60000) opts.departureTime = new Date(departMs).toISOString();
    if (state.stops && state.stops.length) opts.intermediates = state.stops;
    const body = buildRoutesRequest(origin, destination, opts);
    body.computeAlternativeRoutes = false;
    return body;
  }

  function formatClock(ms) {
    try {
      return new Date(ms).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
    } catch (e) {
      return "";
    }
  }

  function formatDayPrefix(ms) {
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return "";
    const tomorrow = new Date(now.getTime() + 86400000);
    if (d.toDateString() === tomorrow.toDateString()) return "Tomorrow ";
    return d.toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" }) + " ";
  }

  function offsetLabel(min) {
    if (min === 0) return "Now";
    return "+" + min + " min";
  }

  /**
   * Runs the leave-time comparison for the trip.
   * ctx: { origin, destination, departDate (leave mode, optional), arriveBy (Date|null), baseDurationSec }
   */
  async function runLeaveComparison(ctx) {
    const section = $("leave-time");
    if (!section) return;
    const seq = ++x.compareSeq;
    section.hidden = false;
    $("leave-time-status").textContent = "Checking traffic…";
    $("leave-time-summary").textContent = "";
    $("leave-time-list").textContent = "";
    const arriveBox = $("arrive-by-result");
    arriveBox.hidden = true;
    arriveBox.textContent = "";

    const nowMs = Date.now();
    const baseMs = ctx.departDate ? Math.max(ctx.departDate.getTime(), nowMs) : nowMs;
    const baseIsNow = baseMs - nowMs <= 60000;

    // Build candidate set: base + offsets, plus arrive-by probes.
    const candidates = [];
    function addCandidate(ms, tag) {
      const rounded = Math.round(ms / 60000) * 60000;
      const existing = candidates.find(function (c) { return Math.abs(c.ms - rounded) < 60000; });
      if (existing) {
        if (tag) existing.tags[tag] = true;
        return existing;
      }
      const c = { ms: rounded, tags: {} };
      if (tag) c.tags[tag] = true;
      candidates.push(c);
      return c;
    }
    LEAVE_OFFSETS_MIN.forEach(function (m) {
      const c = addCandidate(baseMs + m * 60000, m === 0 ? "base" : null);
      c.offsetMin = c.offsetMin == null ? m : Math.min(c.offsetMin, m);
    });

    if (ctx.arriveBy) {
      const target = ctx.arriveBy.getTime() - (ctx.baseDurationSec || 1800) * 1000;
      [-30, -15, 0, 10].forEach(function (m) {
        const t = target + m * 60000;
        if (t >= nowMs - 30000) addCandidate(t, "probe");
      });
    }
    candidates.sort(function (a, b) { return a.ms - b.ms; });

    const results = await Promise.all(candidates.map(async function (c) {
      // Reuse the route already computed for "now"/base if it matches.
      if (c.tags.base && ctx.baseIsNow !== false && ctx.baseDurationSec && isFinite(ctx.baseDurationSec)) {
        return Object.assign({}, c, { durationSec: ctx.baseDurationSec, reused: true });
      }
      try {
        const r = await compareFetch(compareBody(ctx.origin, ctx.destination, c.ms, nowMs));
        return Object.assign({}, c, { durationSec: r.durationSec, description: r.description });
      } catch (e) {
        return Object.assign({}, c, { durationSec: NaN, failed: true });
      }
    }));

    if (seq !== x.compareSeq) return; // superseded
    $("leave-time-status").textContent = "";

    const ok = results.filter(function (r) { return isFinite(r.durationSec); });
    if (!ok.length) {
      $("leave-time-summary").textContent = "Couldn't compare departure times right now. Please try again later.";
      return;
    }

    // Standard comparison rows: those from the offset set (not pure probes)
    const std = results.filter(function (r) { return r.offsetMin != null; });
    const baseRow = std.find(function (r) { return r.tags.base; }) || std[0];
    const stdOk = std.filter(function (r) { return isFinite(r.durationSec); });
    let bestStd = null;
    stdOk.forEach(function (r) {
      if (!bestStd || r.durationSec < bestStd.durationSec - 0.5) bestStd = r; // earliest on ties
    });

    renderLeaveChart(std, bestStd, baseRow, baseIsNow);

    // Summary text
    const summary = $("leave-time-summary");
    if (bestStd && baseRow && isFinite(baseRow.durationSec)) {
      const saved = baseRow.durationSec - bestStd.durationSec;
      const baseWord = baseIsNow ? "leaving now" : "leaving at " + formatDayPrefix(baseRow.ms) + formatClock(baseRow.ms);
      if (bestStd === baseRow || Math.round(saved) < 60) {
        if (bestStd !== baseRow && Math.round(saved) > 0) {
          summary.textContent = "Leaving " + (bestStd.offsetMin ? "in " + offsetLabel(bestStd.offsetMin).replace("+", "") : "now") +
            " is only " + formatPreciseDiff(saved) + " faster than " + baseWord + ". " +
            (baseIsNow ? "Leaving now is fine." : "");
        } else {
          summary.textContent = baseIsNow ? "Leaving now is the best option in the next 2 hours."
            : "Your chosen departure time is the best option in the following 2 hours.";
        }
      } else {
        const when = bestStd.offsetMin === 0 ? "now" : "at " + formatDayPrefix(bestStd.ms) + formatClock(bestStd.ms) +
          " (in " + offsetLabel(bestStd.offsetMin).replace("+", "") + ")";
        summary.textContent = "Best: leave " + when + " — saves " + formatPreciseDiff(saved) + " vs " + baseWord + ".";
      }
    }

    // Arrive-by: if the latest on-time sample still has lots of slack, probe a later departure (max 2 extra calls).
    if (ctx.arriveBy) {
      const arriveMs = ctx.arriveBy.getTime();
      for (let i = 0; i < 2; i++) {
        const ok = results.filter(function (r) { return isFinite(r.durationSec); });
        const onTime = ok.filter(function (r) { return r.ms + r.durationSec * 1000 <= arriveMs + 30000; });
        if (!onTime.length) break;
        onTime.sort(function (a, b) { return b.ms - a.ms; });
        const latest = onTime[0];
        const slackMin = (arriveMs - (latest.ms + latest.durationSec * 1000)) / 60000;
        if (slackMin < 5) break;
        const laterExists = ok.some(function (r) { return r.ms > latest.ms + 60000; });
        let probeMs = latest.ms + Math.max(5, Math.floor(slackMin - 2)) * 60000;
        if (laterExists) {
          const nextLater = Math.min.apply(null, ok.filter(function (r) { return r.ms > latest.ms + 60000; }).map(function (r) { return r.ms; }));
          probeMs = Math.min(probeMs, latest.ms + Math.round((nextLater - latest.ms) / 2 / 60000) * 60000);
        }
        if (probeMs <= latest.ms + 2 * 60000) break;
        try {
          const r = await compareFetch(compareBody(ctx.origin, ctx.destination, probeMs, Date.now()));
          if (seq !== x.compareSeq) return;
          results.push({ ms: probeMs, tags: { probe: true }, durationSec: r.durationSec });
        } catch (e) {
          break;
        }
      }
      results.sort(function (a, b) { return a.ms - b.ms; });
      renderArriveBy(results, arriveMs, nowMs);
    }
  }

  function renderLeaveChart(rows, best, baseRow, baseIsNow) {
    const list = $("leave-time-list");
    list.textContent = "";
    const ok = rows.filter(function (r) { return isFinite(r.durationSec); });
    const maxDur = Math.max.apply(null, ok.map(function (r) { return r.durationSec; }).concat([1]));
    const minDur = Math.min.apply(null, ok.map(function (r) { return r.durationSec; }).concat([maxDur]));
    rows.forEach(function (r) {
      const li = el("li", "leave-row" + (r === best ? " is-best" : ""));
      const label = el("div", "leave-label");
      const main = r.offsetMin === 0 ? (baseIsNow ? "Now" : "Chosen") : offsetLabel(r.offsetMin);
      label.appendChild(el("span", "leave-offset", main));
      label.appendChild(el("span", "leave-clock", formatDayPrefix(r.ms) + formatClock(r.ms)));
      li.appendChild(label);

      const barWrap = el("div", "leave-bar-wrap");
      const bar = el("div", "leave-bar");
      if (isFinite(r.durationSec)) {
        // Scale so differences are visible: baseline at 60% of the shortest.
        const floor = minDur * 0.6;
        const pct = maxDur > floor ? 20 + 80 * (r.durationSec - floor) / (maxDur - floor) : 100;
        bar.style.width = Math.max(20, Math.min(100, pct)).toFixed(1) + "%";
      } else {
        bar.style.width = "0%";
      }
      barWrap.appendChild(bar);
      li.appendChild(barWrap);

      const val = el("div", "leave-value");
      val.appendChild(el("span", "leave-dur", isFinite(r.durationSec) ? formatDuration(r.durationSec) : "—"));
      if (r === best) {
        val.appendChild(el("span", "leave-badge", "Best"));
      } else if (baseRow && isFinite(baseRow.durationSec) && isFinite(r.durationSec)) {
        const d = r.durationSec - baseRow.durationSec;
        if (Math.round(d) !== 0) {
          const t = el("span", "leave-delta" + (d < 0 ? " is-faster" : ""), (d < 0 ? "−" : "+") + formatPreciseDiff(d));
          val.appendChild(t);
        }
      }
      li.appendChild(val);
      list.appendChild(li);
    });
  }

  function endPunct(s) {
    return /[.!?]$/.test(String(s)) ? "" : ".";
  }

  function renderArriveBy(results, arriveMs, nowMs) {
    const box = $("arrive-by-result");
    box.textContent = "";
    box.hidden = false;
    const ok = results.filter(function (r) { return isFinite(r.durationSec); })
      .map(function (r) { return Object.assign({}, r, { arrivalMs: r.ms + r.durationSec * 1000 }); });
    const target = formatDayPrefix(arriveMs) + formatClock(arriveMs);
    const onTime = ok.filter(function (r) { return r.arrivalMs <= arriveMs + 30000; });
    const title = el("p", "arrive-title");
    const detail = el("p", "arrive-detail");
    if (onTime.length) {
      onTime.sort(function (a, b) { return b.ms - a.ms; });
      const latest = onTime[0];
      const isNow = latest.ms - nowMs <= 60000;
      title.textContent = isNow
        ? "Leave now to arrive by " + target + endPunct(target)
        : "Leave by " + formatDayPrefix(latest.ms) + formatClock(latest.ms) + " to arrive by " + target + endPunct(target);
      const slack = (arriveMs - latest.arrivalMs) / 1000;
      detail.textContent = "Drive about " + formatDuration(latest.durationSec) + " with traffic, arriving around " +
        formatClock(latest.arrivalMs) + (slack >= 60 ? " (" + formatPreciseDiff(slack) + " spare)" : endPunct(formatClock(latest.arrivalMs))) +
        " Based on " + ok.length + " sampled departure times.";
    } else if (ok.length) {
      ok.sort(function (a, b) { return a.arrivalMs - b.arrivalMs; });
      const earliest = ok[0];
      const late = (earliest.arrivalMs - arriveMs) / 1000;
      title.textContent = "You may not make it by " + target + endPunct(target);
      detail.textContent = "The earliest sampled arrival is about " + formatClock(earliest.arrivalMs) +
        " (leaving " + formatClock(earliest.ms) + "), " + formatPreciseDiff(late) + " late.";
    } else {
      title.textContent = "Couldn't check arrival times right now.";
    }
    box.appendChild(title);
    if (detail.textContent) box.appendChild(detail);
  }

  /* ---------------- Install hint (iOS Safari) ---------------- */

  function setupInstallHint() {
    const hint = $("install-hint");
    if (!hint) return;
    const ua = navigator.userAgent || "";
    const isIOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isOtherIOSBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    let standalone = false;
    try {
      standalone = navigator.standalone === true || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    } catch (e) { /* ignore */ }
    const dismissed = loadJSON(STORE_INSTALL_HINT, false) === true;
    if (isIOS && !isOtherIOSBrowser && !standalone && !dismissed) {
      hint.hidden = false;
    }
    const close = $("install-dismiss");
    if (close) {
      close.addEventListener("click", function () {
        hint.hidden = true;
        saveJSON(STORE_INSTALL_HINT, true);
      });
    }
  }

  /* ---------------- Service worker ---------------- */

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(function () { /* offline support unavailable */ });
    });
  }

  /* ---------------- Wiring ---------------- */

  function bindExtras() {
    const swap = $("swap-btn");
    if (swap) swap.addEventListener("click", swapEndpoints);
    const add = $("fav-add");
    if (add) add.addEventListener("click", function () { openFavSheet(null); });
    const clear = $("recent-clear");
    if (clear) {
      clear.addEventListener("click", function () {
        x.recents = [];
        saveJSON(STORE_RECENTS, x.recents);
        renderRecents();
      });
    }
    ["mode-leave", "mode-arrive"].forEach(function (id) {
      const b = $(id);
      if (b) b.addEventListener("click", function () { setTimeMode(b.dataset.mode); hideError(); });
    });
    document.querySelectorAll("[data-close-sheet]").forEach(function (b) {
      b.addEventListener("click", closeFavSheet);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeFavSheet();
    });
    ["from", "to", "location", "keep"].forEach(function (s) {
      const b = $("fav-src-" + s);
      if (!b) return;
      b.addEventListener("click", function () {
        setSheetSource(s);
        if (s === "location" && !x.sheet.location) {
          $("fav-src-location-sub").textContent = "Locating…";
          getPositionPromise().then(function (loc) {
            x.sheet.location = loc;
            $("fav-src-location-sub").textContent = loc.lat.toFixed(5) + ", " + loc.lng.toFixed(5);
          }).catch(function (err) {
            $("fav-src-location-sub").textContent = "Tap to use GPS";
            setSheetError((err && err.userMessage) || "Your location is unavailable.");
          });
        }
      });
    });
    const custom = $("fav-custom-label");
    if (custom) {
      custom.addEventListener("input", function () {
        if (custom.value.trim()) {
          x.sheet.label = "";
          renderLabelChoices();
        }
      });
    }
    const save = $("fav-save");
    if (save) save.addEventListener("click", saveFavouriteFromSheet);
    const del = $("fav-delete");
    if (del) del.addEventListener("click", deleteFavouriteFromSheet);
  }

  function initExtras(PlaceAutocompleteElement) {
    loadStores();
    bindExtras();
    state.PAE = PlaceAutocompleteElement;
    setupSearchAutocomplete(PlaceAutocompleteElement);
    const addBtn = $("add-stop-btn");
    if (addBtn) addBtn.addEventListener("click", function () { hideError(); addStopInput(null); });
    renderFavChips();
    renderFavList();
    renderRecents();
    setTimeMode("leave");
    setupInstallHint();
    registerServiceWorker();
  }


  /* ================= v3: stops along the way + destination weather ================= */

  const PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
  const PLACES_FIELD_MASK = [
    "places.id",
    "places.displayName",
    "places.formattedAddress",
    "places.rating",
    "places.userRatingCount",
    "places.currentOpeningHours.openNow",
    "places.location",
    "places.googleMapsUri",
    "routingSummaries"
  ].join(",");
  const WEATHER_CURRENT_URL = "https://weather.googleapis.com/v1/currentConditions:lookup";
  const WEATHER_HOURLY_URL = "https://weather.googleapis.com/v1/forecast/hours:lookup";
  const STOP_CATEGORIES = {
    gas: { label: "Gas", query: "gas station", emoji: "⛽" },
    coffee: { label: "Coffee", query: "coffee", emoji: "☕" },
    food: { label: "Food", query: "restaurant", emoji: "🍔" },
    ev: { label: "EV charging", query: "EV charging station", emoji: "🔌" },
    washroom: { label: "Washroom / rest stop", query: "public washroom OR rest stop", emoji: "🚻" }
  };

  const v3 = {
    stopCategory: null,
    stopsSeq: 0,
    stopMarkers: [],
    stopResults: [],
    weatherSeq: 0,
    weatherUnavailable: false,
    baseline: null // { durationSec, distanceMeters } for the route without added stops
  };

  function selectedRoute() {
    return state.routes && state.routes.length ? state.routes[state.selectedIndex] : null;
  }

  function routeEndpointLatLng(route, which) {
    if (!route || !route.path || !route.path.length) return null;
    const p = which === "start" ? route.path[0] : route.path[route.path.length - 1];
    return toLatLngLiteral(p);
  }

  /* ---------------- Stops along the way ---------------- */

  function setStopsMessage(text) {
    const m = $("stops-message");
    if (!m) return;
    m.textContent = text || "";
    m.hidden = !text;
  }

  function clearStopMarkers() {
    v3.stopMarkers.forEach(function (m) {
      try { if (typeof m.setMap === "function") m.setMap(null); else m.map = null; } catch (e) { /* ignore */ }
    });
    v3.stopMarkers = [];
  }

  function makeStopMarkerContent(cat, idx) {
    const node = document.createElement("div");
    node.className = "stop-marker";
    node.textContent = (cat && cat.emoji ? cat.emoji : "📍");
    const badge = document.createElement("span");
    badge.className = "stop-marker-num";
    badge.textContent = String(idx + 1);
    node.appendChild(badge);
    return node;
  }

  function pixelDistance(a, b) {
    try {
      const proj = state.map.getProjection && state.map.getProjection();
      const zoom = state.map.getZoom();
      if (!proj || !isFinite(zoom)) return Infinity;
      const pa = proj.fromLatLngToPoint(new google.maps.LatLng(a.lat, a.lng));
      const pb = proj.fromLatLngToPoint(new google.maps.LatLng(b.lat, b.lng));
      const scale = Math.pow(2, zoom);
      return Math.hypot((pa.x - pb.x) * scale, (pa.y - pb.y) * scale);
    } catch (e) {
      return Infinity;
    }
  }

  function isAddedStop(r) {
    return state.stops.some(function (st) {
      return (st.placeId && st.placeId === r.placeId) ||
        (st.location && r.location && Math.abs(st.location.lat - r.location.lat) < 1e-5 && Math.abs(st.location.lng - r.location.lng) < 1e-5);
    });
  }

  let categoryRedrawTimer = null;
  function scheduleCategoryMarkerRedraw() {
    if (categoryRedrawTimer) clearTimeout(categoryRedrawTimer);
    categoryRedrawTimer = setTimeout(function () {
      categoryRedrawTimer = null;
      if (v3.stopResults && v3.stopResults.length) drawStopMarkers(v3.stopResults);
    }, 250);
  }

  let categoryZoomBound = false;
  function bindCategoryZoomRedraw() {
    if (categoryZoomBound || !state.map) return;
    try {
      state.map.addListener("zoom_changed", scheduleCategoryMarkerRedraw);
      state.map.addListener("idle", scheduleCategoryMarkerRedraw);
      categoryZoomBound = true;
    } catch (e) { /* ignore */ }
  }

  function pixelDelta(from, to) {
    try {
      const proj = state.map.getProjection && state.map.getProjection();
      const zoom = state.map.getZoom();
      if (!proj || !isFinite(zoom)) return null;
      const pa = proj.fromLatLngToPoint(new google.maps.LatLng(from.lat, from.lng));
      const pb = proj.fromLatLngToPoint(new google.maps.LatLng(to.lat, to.lng));
      const scale = Math.pow(2, zoom);
      return { dx: (pb.x - pa.x) * scale, dy: (pb.y - pa.y) * scale };
    } catch (e) {
      return null;
    }
  }

  /** Moves a category marker's content aside if it would cover the A/B pins or numbered stops. */
  function spreadCategoryMarker(node, pos, occupied) {
    const MIN = 40;
    const rel = occupied.map(function (o) { return pixelDelta(pos, o); }).filter(function (d) {
      return d && Math.hypot(d.dx, d.dy) < 70;
    });
    if (!rel.length) return;
    const candidates = [[-48, 0], [48, 0], [0, -54], [0, 46], [-42, -42], [42, -42], [-42, 38], [42, 38], [-84, 0], [84, 0]];
    let best = null;
    let bestScore = -Infinity;
    candidates.forEach(function (c, i) {
      let minD = Infinity;
      rel.forEach(function (d) { minD = Math.min(minD, Math.hypot(d.dx - c[0], d.dy - c[1])); });
      if (minD >= MIN) {
        // First candidate (in preference order) that clears every nearby pin wins.
        if (best === null || bestScore < MIN) { best = c; bestScore = Math.max(bestScore, MIN); }
        return;
      }
      if ((best === null || bestScore < MIN) && minD > bestScore) { best = c; bestScore = minD; }
    });
    if (best) {
      node.style.transform = "translate(" + best[0] + "px, " + best[1] + "px)";
      node.classList.add("is-offset");
    }
  }

  function occupiedMapPoints() {
    const pts = [];
    const route = selectedRoute() || state.routes[0];
    if (route && route.path && route.path.length) {
      pts.push(toLatLngLiteral(route.path[0]));
      pts.push(toLatLngLiteral(route.path[route.path.length - 1]));
    }
    state.stops.forEach(function (st) { if (st.location) pts.push(st.location); });
    return pts.filter(Boolean);
  }

  function drawStopMarkers(results) {
    clearStopMarkers();
    if (!state.map) return;
    bindCategoryZoomRedraw();
    const occupied = occupiedMapPoints();
    const cat = STOP_CATEGORIES[v3.stopCategory];
    results.forEach(function (r, idx) {
      if (!r.location) return;
      // Places already added as stops are shown by the numbered stop pins.
      if (isAddedStop(r)) return;
      try {
        if (state.AdvancedMarker) {
          const node = makeStopMarkerContent(cat, idx);
          spreadCategoryMarker(node, r.location, occupied);
          const m = new state.AdvancedMarker({
            position: r.location,
            map: state.map,
            content: node,
            title: r.name,
            zIndex: 15
          });
          m.addEventListener("gmp-click", function () { highlightStop(idx, true); });
          v3.stopMarkers.push(m);
        } else if (state.MarkerCtor) {
          const m = new state.MarkerCtor({
            position: r.location,
            map: state.map,
            label: { text: String(idx + 1), color: "#ffffff", fontWeight: "700" },
            title: r.name,
            zIndex: 15
          });
          m.addListener("click", function () { highlightStop(idx, true); });
          v3.stopMarkers.push(m);
        }
      } catch (e) { /* markers optional */ }
    });
  }

  function highlightStop(idx, fromMap) {
    const items = document.querySelectorAll("#stops-list .stop-item");
    items.forEach(function (li, i) { li.classList.toggle("is-highlight", i === idx); });
    if (fromMap && items[idx]) {
      try { items[idx].scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" }); } catch (e) { /* ignore */ }
    }
    const r = v3.stopResults[idx];
    if (r && r.location && state.map && fromMap === false) {
      state.map.panTo(r.location);
    }
  }

  function baselineForDetour(route) {
    // Compare against the direct trip (without added stops) when we know it.
    if (state.stops.length && v3.baseline) return v3.baseline;
    return { durationSec: route.durationSec, distanceMeters: route.distanceMeters };
  }

  function detourInfo(summary, base) {
    if (!summary || !Array.isArray(summary.legs) || summary.legs.length < 2) return null;
    const l0 = summary.legs[0] || {};
    const l1 = summary.legs[1] || {};
    const d0 = parseDurationSeconds(l0.duration);
    const d1 = parseDurationSeconds(l1.duration);
    if (!isFinite(d0) || !isFinite(d1)) return null;
    const totalSec = d0 + d1;
    const totalM = (typeof l0.distanceMeters === "number" ? l0.distanceMeters : 0) +
      (typeof l1.distanceMeters === "number" ? l1.distanceMeters : 0);
    const out = { totalSec: totalSec, totalM: totalM, toStopSec: d0 };
    if (base && isFinite(base.durationSec)) out.extraSec = totalSec - base.durationSec;
    if (base && isFinite(base.distanceMeters) && totalM) out.extraM = totalM - base.distanceMeters;
    return out;
  }

  function formatExtra(sec) {
    if (!isFinite(sec)) return "";
    const s = Math.round(sec);
    if (s < 60) return s <= 30 ? "minimal detour" : "+" + s + " s";
    return "+" + formatPreciseDiff(s);
  }

  function formatExtraKm(m) {
    if (!isFinite(m)) return "";
    if (m < 100) return "";
    return "+" + (m / 1000).toFixed(1) + " km";
  }

  async function searchStopsAlongRoute(categoryKey) {
    const section = $("stops");
    const route = selectedRoute();
    if (!section || !route) return;
    const cat = STOP_CATEGORIES[categoryKey];
    if (!cat) return;
    v3.stopCategory = categoryKey;
    const seq = ++v3.stopsSeq;
    document.querySelectorAll("#stop-chips .stop-chip").forEach(function (c) {
      const active = c.dataset.stop === categoryKey;
      c.classList.toggle("is-active", active);
      c.setAttribute("aria-pressed", active ? "true" : "false");
    });
    $("stops-hint").hidden = true;
    $("stops-status").textContent = "Searching…";
    setStopsMessage("");
    $("stops-list").textContent = "";
    clearStopMarkers();

    if (!route.encodedPolyline) {
      $("stops-status").textContent = "";
      setStopsMessage("Route details aren't available for a stop search.");
      return;
    }
    const originLL = routeEndpointLatLng(route, "start");
    const body = {
      textQuery: cat.query,
      searchAlongRouteParameters: { polyline: { encodedPolyline: route.encodedPolyline } },
      pageSize: 5,
      languageCode: "en-CA"
    };
    const routingParameters = { travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" };
    if (originLL) routingParameters.origin = { latitude: originLL.lat, longitude: originLL.lng };
    if (dom.avoidTolls.checked || dom.avoidHighways.checked) {
      routingParameters.routeModifiers = {
        avoidTolls: !!dom.avoidTolls.checked,
        avoidHighways: !!dom.avoidHighways.checked
      };
    }
    body.routingParameters = routingParameters;

    let data = null;
    let status = 0;
    try {
      const res = await fetch(PLACES_SEARCH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": API_KEY,
          "X-Goog-FieldMask": PLACES_FIELD_MASK
        },
        body: JSON.stringify(body)
      });
      status = res.status;
      try { data = await res.json(); } catch (e) { data = null; }
    } catch (e) {
      if (seq !== v3.stopsSeq) return;
      $("stops-status").textContent = "";
      setStopsMessage("Network error while searching for stops. Check your connection and try again.");
      return;
    }
    if (seq !== v3.stopsSeq) return;
    $("stops-status").textContent = "";
    if (status < 200 || status >= 300) {
      setStopsMessage(status === 403
        ? "Stop search isn't available right now (Google Places API access was denied)."
        : "Couldn't search for stops right now. Please try again.");
      return;
    }
    const places = data && Array.isArray(data.places) ? data.places : [];
    const summaries = data && Array.isArray(data.routingSummaries) ? data.routingSummaries : [];
    const base = baselineForDetour(route);
    const results = places.slice(0, 5).map(function (p, i) {
      const loc = p.location ? { lat: p.location.latitude, lng: p.location.longitude } : null;
      const openNow = p.currentOpeningHours && typeof p.currentOpeningHours.openNow === "boolean"
        ? p.currentOpeningHours.openNow : null;
      return {
        placeId: p.id || null,
        name: (p.displayName && p.displayName.text) || "Unnamed place",
        address: p.formattedAddress || "",
        rating: typeof p.rating === "number" ? p.rating : null,
        ratingCount: typeof p.userRatingCount === "number" ? p.userRatingCount : null,
        openNow: openNow,
        location: loc,
        googleMapsUri: p.googleMapsUri || "",
        detour: detourInfo(summaries[i], base)
      };
    }).filter(function (r) { return r.location || r.placeId; });

    v3.stopResults = results;
    if (!results.length) {
      setStopsMessage("No " + cat.label.toLowerCase() + " stops found along this route.");
      return;
    }
    renderStopsList(results, cat);
    drawStopMarkers(results);
  }

  function renderStopsList(results, cat) {
    const list = $("stops-list");
    list.textContent = "";
    results.forEach(function (r, idx) {
      const li = el("li", "stop-item");
      const head = el("div", "stop-head");
      const num = el("span", "stop-num", String(idx + 1));
      head.appendChild(num);
      const titleWrap = el("div", "stop-title-wrap");
      titleWrap.appendChild(el("span", "stop-name", r.name));
      if (r.address) titleWrap.appendChild(el("span", "stop-address", r.address));
      head.appendChild(titleWrap);
      li.appendChild(head);

      const meta = el("div", "stop-meta");
      if (r.rating != null) {
        meta.appendChild(el("span", "stop-pill stop-rating", "★ " + r.rating.toFixed(1) + (r.ratingCount ? " (" + r.ratingCount + ")" : "")));
      }
      if (r.openNow === true) meta.appendChild(el("span", "stop-pill stop-open", "Open now"));
      if (r.openNow === false) meta.appendChild(el("span", "stop-pill stop-closed", "Closed now"));
      if (r.detour) {
        const extra = formatExtra(r.detour.extraSec);
        const km = formatExtraKm(r.detour.extraM);
        let txt = extra === "minimal detour" ? "Minimal detour" : "Detour " + extra;
        if (km) txt += " · " + km;
        if (isFinite(r.detour.totalSec)) txt += " · trip " + formatDuration(r.detour.totalSec);
        meta.appendChild(el("span", "stop-pill stop-detour", txt));
      }
      li.appendChild(meta);

      const actions = el("div", "stop-actions");
      const already = state.stops.some(function (st) {
        return (st.placeId && st.placeId === r.placeId) ||
          (st.location && r.location && Math.abs(st.location.lat - r.location.lat) < 1e-5 && Math.abs(st.location.lng - r.location.lng) < 1e-5);
      });
      const add = el("button", "mini-btn" + (already ? " is-added" : ""), already ? "Added ✓" : "Add as stop");
      add.type = "button";
      add.disabled = already;
      add.setAttribute("aria-label", "Add " + r.name + " as a stop");
      add.addEventListener("click", function () { addStop(r); });
      actions.appendChild(add);
      if (r.googleMapsUri) {
        const link = el("a", "mini-btn mini-btn-plain", "View");
        link.href = r.googleMapsUri;
        link.target = "_blank";
        link.rel = "noopener";
        actions.appendChild(link);
      }
      li.appendChild(actions);
      li.addEventListener("click", function (e) {
        if (e.target.closest("button, a")) return;
        highlightStop(idx, false);
      });
      list.appendChild(li);
    });
  }

  function renderStopBanner() {
    const banner = $("stop-banner");
    if (!banner) return;
    if (!state.stops.length) {
      banner.hidden = true;
      return;
    }
    const names = state.stops.map(function (st) { return st.name; }).join(", ");
    let txt = (state.stops.length > 1 ? state.stops.length + " stops: " : "Stop: ") +
      state.stops.map(function (st, i) { return (state.stops.length > 1 ? (i + 1) + ". " : "") + (st.name || endpointName(st)); }).join(" · ");
    if (v3.baseline && state.routes.length) {
      const extra = state.routes[0].durationSec - v3.baseline.durationSec;
      if (isFinite(extra)) {
        const ex = formatExtra(extra);
        txt += " · trip " + formatDuration(state.routes[0].durationSec) + " (" + (ex.charAt(0) === "+" ? ex + " vs direct" : ex) + ")";
      }
    }
    $("stop-banner-text").textContent = txt;
    banner.hidden = false;
  }

  async function recomputeWithStops() {
    if (!state.lastOrigin || !state.lastDestination) return;
    const ld = state.lastDepart || {};
    const body = buildRoutesRequest(state.lastOrigin, state.lastDestination, {
      avoidTolls: dom.avoidTolls.checked,
      avoidHighways: dom.avoidHighways.checked,
      departureTime: ld.departureTime || undefined,
      intermediates: state.stops
    });
    setBusy(true);
    try {
      const raw = await fetchRoutes(body);
      const routes = normalizeRoutes(raw);
      if (!routes.length) throw userError("No driving route found through that stop.");
      state.routes = routes;
      state.selectedIndex = 0;
      drawRoutes(routes);
      renderResults(routes, ld.date || null, ld.arriveBy || null);
      selectRoute(0, false);
      recordRecentTrip(state.lastOrigin, state.lastDestination, state.stops);
      renderStopBanner();
      onRouteComputedExtras();
      runLeaveComparison({
        origin: state.lastOrigin,
        destination: state.lastDestination,
        departDate: ld.date || null,
        arriveBy: ld.arriveBy || null,
        baseDurationSec: routes[0].durationSec,
        baseIsNow: !ld.date
      });
      if (isMobileLayout()) {
        try { dom.results.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" }); } catch (e) { /* ignore */ }
      }
    } catch (err) {
      showError((err && err.userMessage) || "Couldn't recompute the route with that stop.");
    } finally {
      setBusy(false);
    }
  }

  function addStop(r) {
    hideError();
    if (!state.stops.length && state.routes.length) {
      // Remember the direct trip so detours stay comparable.
      const fastest = state.routes[0];
      v3.baseline = { durationSec: fastest.durationSec, distanceMeters: fastest.distanceMeters };
    }
    // Append to the same stop list shown between From and To (up to MAX_STOPS).
    if (state.stopFields.length >= MAX_STOPS) {
      showError("You can add up to " + MAX_STOPS + " stops. Remove one to add another.");
      return;
    }
    const st = {
      placeId: r.placeId || null,
      location: r.location || null,
      name: r.name,
      text: r.address || r.name,
      label: r.address || r.name
    };
    const entry = addStopInput({ endpoint: st, displayText: r.name }, { noFocus: true });
    if (!entry) return;
    collectStopsFromInputs();
    rerenderStopResultsAdded();
    recomputeWithStops();
  }

  /** If results are on screen, recompute the route after a stop is removed or reordered. */
  function stopsChangedAfterResults() {
    if (!state.lastOrigin || !state.lastDestination || !state.routes.length) {
      collectStopsFromInputs();
      return;
    }
    const check = collectStopsFromInputs();
    if (!check.ok) return; // an empty stop row is being edited; wait for the next search
    if (!state.stops.length) v3.baseline = null;
    rerenderStopResultsAdded();
    recomputeWithStops();
  }

  function rerenderStopResultsAdded() {
    if (v3.stopResults && v3.stopResults.length) renderStopsList(v3.stopResults, STOP_CATEGORIES[v3.stopCategory]);
  }

  function removeStops() {
    setStopInputsFromList([]);
    state.stops = [];
    v3.baseline = null;
    recomputeWithStops();
  }

  /* ---------------- Destination weather ---------------- */

  const WEATHER_EMOJI = [
    [/THUNDER/, "⛈️"],
    [/SNOW|BLIZZARD|FLURR|SLEET|ICE/, "🌨️"],
    [/RAIN|SHOWER|DRIZZLE/, "🌧️"],
    [/FOG|HAZE|MIST/, "🌫️"],
    [/WIND/, "💨"],
    [/CLOUDY/, "☁️"],
    [/PARTLY|MOSTLY_CLEAR/, "⛅"],
    [/CLEAR|SUNNY/, "☀️"]
  ];

  function weatherEmoji(type, isDaytime) {
    const t = String(type || "").toUpperCase();
    for (let i = 0; i < WEATHER_EMOJI.length; i++) {
      if (WEATHER_EMOJI[i][0].test(t)) {
        if (WEATHER_EMOJI[i][1] === "☀️" && isDaytime === false) return "🌙";
        if (WEATHER_EMOJI[i][1] === "⛅" && isDaytime === false) return "☁️";
        return WEATHER_EMOJI[i][1];
      }
    }
    return "🌡️";
  }

  function tempText(t) {
    if (!t || typeof t.degrees !== "number") return "";
    return Math.round(t.degrees) + "°" + (t.unit === "FAHRENHEIT" ? "F" : "C");
  }

  function precipPercent(p) {
    const prob = p && p.probability;
    return prob && typeof prob.percent === "number" ? prob.percent : null;
  }

  async function weatherGet(url, lat, lng, extra) {
    const qs = new URLSearchParams({
      "location.latitude": String(lat),
      "location.longitude": String(lng),
      unitsSystem: "METRIC",
      languageCode: "en"
    });
    Object.keys(extra || {}).forEach(function (k) { qs.set(k, String(extra[k])); });
    const res = await fetch(url + "?" + qs.toString(), {
      method: "GET",
      headers: { "X-Goog-Api-Key": API_KEY }
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data: data };
  }

  function arrivalTimeMs(route) {
    const ld = state.lastDepart || {};
    if (ld.arriveBy) return ld.arriveBy.getTime();
    const base = ld.date ? ld.date.getTime() : Date.now();
    return base + (route && isFinite(route.durationSec) ? route.durationSec * 1000 : 0);
  }

  async function loadDestinationWeather() {
    const section = $("weather");
    if (!section) return;
    if (v3.weatherUnavailable) { section.hidden = true; return; }
    const route = selectedRoute();
    const dest = routeEndpointLatLng(route, "end");
    if (!dest) { section.hidden = true; return; }
    const seq = ++v3.weatherSeq;

    let cur;
    try {
      cur = await weatherGet(WEATHER_CURRENT_URL, dest.lat, dest.lng);
    } catch (e) {
      section.hidden = true;
      return;
    }
    if (seq !== v3.weatherSeq) return;
    if (cur.status === 403 || cur.status === 401) {
      v3.weatherUnavailable = true; // key not authorized for Weather API: hide quietly
      section.hidden = true;
      return;
    }
    if (cur.status !== 200 || !cur.data) { section.hidden = true; return; }

    const d = cur.data;
    const nowBox = $("weather-now");
    nowBox.textContent = "";
    const icon = el("span", "weather-icon", weatherEmoji(d.weatherCondition && d.weatherCondition.type, d.isDaytime));
    nowBox.appendChild(icon);
    const main = el("div", "weather-main");
    main.appendChild(el("span", "weather-temp", tempText(d.temperature) || "—"));
    const desc = d.weatherCondition && d.weatherCondition.description && d.weatherCondition.description.text;
    main.appendChild(el("span", "weather-desc", desc || ""));
    nowBox.appendChild(main);
    const details = el("div", "weather-details");
    const feels = tempText(d.feelsLikeTemperature);
    if (feels) details.appendChild(el("span", null, "Feels like " + feels));
    const pp = precipPercent(d.precipitation);
    if (pp != null) details.appendChild(el("span", null, "Precipitation " + pp + "%"));
    if (d.wind && d.wind.speed && typeof d.wind.speed.value === "number") {
      details.appendChild(el("span", null, "Wind " + Math.round(d.wind.speed.value) + " km/h"));
    }
    nowBox.appendChild(details);
    const destName = state.lastDestination ? shortName(endpointName(state.lastDestination)) : "";
    $("weather-place").textContent = destName;
    section.hidden = false;

    // Hourly forecast around arrival (only if arrival is in the future beyond the current hour).
    const arrBox = $("weather-arrival");
    arrBox.hidden = true;
    arrBox.textContent = "";
    const arrivalMs = arrivalTimeMs(route);
    const hoursAhead = Math.ceil((arrivalMs - Date.now()) / 3600000) + 1;
    if (hoursAhead < 1 || hoursAhead > 24) return;
    try {
      const hourly = await weatherGet(WEATHER_HOURLY_URL, dest.lat, dest.lng, { hours: Math.max(2, hoursAhead) });
      if (seq !== v3.weatherSeq) return;
      if (hourly.status !== 200 || !hourly.data || !Array.isArray(hourly.data.forecastHours)) return;
      let best = null;
      hourly.data.forecastHours.forEach(function (h) {
        const st = h.interval && h.interval.startTime ? Date.parse(h.interval.startTime) : NaN;
        const en = h.interval && h.interval.endTime ? Date.parse(h.interval.endTime) : st + 3600000;
        if (isFinite(st) && arrivalMs >= st && arrivalMs < en) best = h;
      });
      if (!best) return;
      const hDesc = best.weatherCondition && best.weatherCondition.description && best.weatherCondition.description.text;
      const hpp = precipPercent(best.precipitation);
      arrBox.appendChild(el("span", "weather-arrival-icon", weatherEmoji(best.weatherCondition && best.weatherCondition.type, best.isDaytime)));
      const txt = "At arrival (~" + formatClock(arrivalMs) + "): " + (tempText(best.temperature) || "") +
        (hDesc ? " · " + hDesc : "") + (hpp != null ? " · Precipitation " + hpp + "%" : "");
      arrBox.appendChild(el("span", null, txt));
      arrBox.hidden = false;
    } catch (e) { /* hourly is optional */ }
  }

  /* ---------------- Hooks ---------------- */

  function onRouteComputedExtras() {
    const stopsSection = $("stops");
    if (stopsSection) stopsSection.hidden = false;
    if (v3.stopCategory) {
      searchStopsAlongRoute(v3.stopCategory);
    }
    loadDestinationWeather();
  }

  function onSelectedRouteChangedExtras() {
    if (v3.stopCategory) searchStopsAlongRoute(v3.stopCategory);
  }

  function bindV3() {
    document.querySelectorAll("#stop-chips .stop-chip").forEach(function (c) {
      c.addEventListener("click", function () { searchStopsAlongRoute(c.dataset.stop); });
    });
    const rm = $("stop-remove");
    if (rm) rm.addEventListener("click", removeStops);
  }


  /* ================= v4: typed stops between start and finish ================= */

  const MAX_STOPS = 5;
  state.stopFields = []; // [{ id, field: {selection,text,pending,seq,programmaticText}, el, row }]
  state.PAE = null;

  function makeStopFieldModel() {
    return { selection: null, text: "", pending: null, seq: 0, programmaticText: null };
  }

  function addStopInput(prefill, opts) {
    const container = $("stops-container");
    if (!container) return null;
    if (state.stopFields.length >= MAX_STOPS) {
      showError("You can add up to " + MAX_STOPS + " stops.");
      return null;
    }
    if (!state.PAE) {
      showError("Address suggestions are still loading. Please try again in a moment.");
      return null;
    }
    const entry = { id: uid(), field: makeStopFieldModel(), el: null, row: null };

    const row = el("div", "stop-input-row");
    const head = el("div", "stop-input-head");
    const label = el("span", "field-label stop-input-label", "Stop");
    head.appendChild(label);
    const controls = el("div", "stop-input-controls");
    const up = el("button", "icon-btn stop-up", "↑");
    up.type = "button";
    const down = el("button", "icon-btn stop-down", "↓");
    down.type = "button";
    const remove = el("button", "icon-btn stop-remove", "×");
    remove.type = "button";
    controls.appendChild(up);
    controls.appendChild(down);
    controls.appendChild(remove);
    head.appendChild(controls);
    row.appendChild(head);

    const box = el("div", "ac-box stop-ac-box");
    row.appendChild(box);
    container.appendChild(row);
    entry.row = row;

    const options = { requestedRegion: "ca", locationBias: { center: GTA_CENTER, radius: BIAS_RADIUS_M } };
    let ac;
    try {
      ac = new state.PAE(options);
    } catch (e) {
      ac = new state.PAE({});
    }
    try { ac.placeholder = "Stop address or place"; } catch (e) { /* ignore */ }
    ac.setAttribute("placeholder", "Stop address or place");
    ac.classList.add("place-ac");
    box.appendChild(ac);
    entry.el = ac;

    const field = entry.field;
    ac.addEventListener("gmp-select", async function (event) {
      try {
        const prediction = event && event.placePrediction;
        if (!prediction || typeof prediction.toPlace !== "function") return;
        const seq = ++field.seq;
        const place = prediction.toPlace();
        await place.fetchFields({ fields: ["displayName", "formattedAddress", "location", "id"] });
        if (seq !== field.seq) return;
        const lbl = place.formattedAddress || place.displayName || "";
        field.selection = {
          placeId: place.id || null,
          location: toLatLngLiteral(place.location),
          label: lbl,
          text: lbl,
          isCurrentLocation: false
        };
        field.text = lbl || field.text;
        field.programmaticText = null;
        hideError();
      } catch (e) {
        showError("Couldn't load details for that stop. Try selecting it again or type a full address.");
      }
    });
    ac.addEventListener("input", function (event) {
      if (field.programmaticText != null) {
        if (readElementText(ac, event) === field.programmaticText) return;
        field.programmaticText = null;
      }
      field.seq++;
      field.pending = null;
      field.selection = null;
      const text = readElementText(ac, event);
      if (text !== null) field.text = text;
      hideError();
    });

    up.addEventListener("click", function () { moveStopInput(entry.id, -1); });
    down.addEventListener("click", function () { moveStopInput(entry.id, 1); });
    remove.addEventListener("click", function () { removeStopInput(entry.id); });

    state.stopFields.push(entry);
    if (prefill) {
      setStopFieldEndpoint(entry, prefill.endpoint, prefill.displayText);
    }
    renumberStopInputs();
    if (!prefill && !(opts && opts.noFocus)) {
      try { ac.focus(); } catch (e) { /* ignore */ }
    }
    return entry;
  }

  function setStopFieldEndpoint(entry, ep, displayText) {
    const field = entry.field;
    field.seq++;
    field.pending = null;
    field.selection = {
      placeId: ep.placeId || null,
      location: ep.location ? { lat: ep.location.lat, lng: ep.location.lng } : null,
      label: ep.label || ep.text || ep.name || "",
      text: ep.text || ep.label || ep.name || "",
      isCurrentLocation: false
    };
    const text = displayText || ep.name || endpointName(ep);
    field.text = text;
    field.programmaticText = text;
    if (entry.el) setElementText(entry.el, text);
  }

  function renumberStopInputs() {
    const container = $("stops-container");
    state.stopFields.forEach(function (entry, i) {
      const label = entry.row.querySelector(".stop-input-label");
      if (label) label.textContent = state.stopFields.length > 1 ? "Stop " + (i + 1) : "Stop";
      entry.el && entry.el.setAttribute("aria-label", "Stop " + (i + 1));
      const up = entry.row.querySelector(".stop-up");
      const down = entry.row.querySelector(".stop-down");
      up.disabled = i === 0;
      down.disabled = i === state.stopFields.length - 1;
      up.hidden = state.stopFields.length < 2;
      down.hidden = state.stopFields.length < 2;
      up.setAttribute("aria-label", "Move stop " + (i + 1) + " up");
      down.setAttribute("aria-label", "Move stop " + (i + 1) + " down");
      entry.row.querySelector(".stop-remove").setAttribute("aria-label", "Remove stop " + (i + 1));
      if (container && entry.row.parentNode === container) container.appendChild(entry.row); // keep DOM order = list order
    });
    const addBtn = $("add-stop-btn");
    if (addBtn) {
      const full = state.stopFields.length >= MAX_STOPS;
      addBtn.disabled = full;
      const t = addBtn.querySelector("span");
      if (t) t.textContent = full ? "Max " + MAX_STOPS + " stops" : "Add stop";
    }
  }

  function moveStopInput(id, dir) {
    const i = state.stopFields.findIndex(function (e) { return e.id === id; });
    const j = i + dir;
    if (i < 0 || j < 0 || j >= state.stopFields.length) return;
    const tmp = state.stopFields[i];
    state.stopFields[i] = state.stopFields[j];
    state.stopFields[j] = tmp;
    renumberStopInputs();
    stopsChangedAfterResults();
  }

  function removeStopInput(id) {
    const i = state.stopFields.findIndex(function (e) { return e.id === id; });
    if (i < 0) return;
    const entry = state.stopFields[i];
    try { entry.row.remove(); } catch (e) { /* ignore */ }
    state.stopFields.splice(i, 1);
    renumberStopInputs();
    hideError();
    stopsChangedAfterResults();
  }

  function resolveStopField(entry) {
    const field = entry.field;
    if (field.selection) {
      const s = field.selection;
      return {
        placeId: s.placeId || null,
        location: s.location || null,
        text: s.text || s.label || field.text || "",
        label: s.label || s.text || field.text || "",
        isCurrentLocation: false
      };
    }
    let text = readElementText(entry.el, null);
    if (text === null) text = field.text;
    text = (text || "").trim();
    if (!text) return null;
    return { placeId: null, location: null, text: text, label: text, isCurrentLocation: false };
  }

  /** Reads the stop inputs. Returns {ok:true} or {ok:false,message}. Also syncs state.stops. */
  function collectStopsFromInputs() {
    const stops = [];
    for (let i = 0; i < state.stopFields.length; i++) {
      const ep = resolveStopField(state.stopFields[i]);
      if (!ep) {
        state.stops = stops;
        return { ok: false, message: "Stop " + (state.stopFields.length > 1 ? (i + 1) + " " : "") + "is empty. Enter a place or remove the stop." };
      }
      const shown = (readElementText(state.stopFields[i].el, null) || "").trim();
      ep.name = shown || endpointName(ep);
      stops.push(ep);
    }
    state.stops = stops;
    return { ok: true };
  }

  function setStopInputsFromList(list) {
    // Clear existing
    state.stopFields.slice().forEach(function (e) { removeStopInput(e.id); });
    (list || []).slice(0, MAX_STOPS).forEach(function (st) {
      addStopInput({ endpoint: st, displayText: st.name || endpointName(st) }, { noFocus: true });
    });
  }

  /** Snapshot stop fields (keeps order) for swap. */
  function snapshotStopFields() {
    return state.stopFields.map(function (entry) {
      const ep = resolveStopField(entry);
      const shown = (readElementText(entry.el, null) || "").trim();
      return ep ? { endpoint: ep, displayText: shown || endpointName(ep) } : null;
    });
  }

  function restoreStopFields(snaps) {
    state.stopFields.slice().forEach(function (e) { removeStopInput(e.id); });
    snaps.forEach(function (s) {
      if (s) addStopInput(s, { noFocus: true });
      else addStopInput(null, { noFocus: true });
    });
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
    state.AdvancedMarker = (markerLib && markerLib.AdvancedMarkerElement) || null;
    state.PinElement = (markerLib && markerLib.PinElement) || null;

    try {
      state.map = new mapsLib.Map(dom.map, {
        center: GTA_CENTER,
        zoom: 10,
        disableDefaultUI: true,
        zoomControl: true,
        gestureHandling: "greedy",
        clickableIcons: false,
        mapId: "DEMO_MAP_ID" // enables AdvancedMarkerElement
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
    try { initExtras(PAE); } catch (e) { /* extras are non-essential */ }
    try { bindV3(); } catch (e) { /* non-essential */ }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

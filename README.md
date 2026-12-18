# Inertia PWA

An original browser-based performance prop built around controlled kinetic scrolling. Install from GitHub Pages using Add to Home Screen on iPhone.

## Feeds

- **Market**: curated shopping examples, optional online demo product search, and user-imported shopping collections.
- **Image Finder**: two-column or single-column visual feed, with optional Wikipedia image search (up to 50 results when available).
- **Encyclopedia**: reference article-style entries, with optional Wikipedia search.

## Performer setup

Hold the address bar or bookmarks icon to open setup (desktop: Alt+M). Choose the feed, target and trigger. Tap **Arm & Return**. For discreet arming, triple-tap the left-hand AA control in the address bar within one second; desktop: Alt+A. No setup panel opens. Haptic feedback is optional and browser-dependent. A prepared target must exist in the active feed. Use Advanced settings → Test force to rehearse.

## Offline shopping collections

Open Setup → Force → Shopping collections. Import a JSON file or paste JSON and save. Each collection has a query and 1–50 items. Example:

```json
{
  "query": "example watches",
  "items": [
    {"title":"Sample watch", "subtitle":"Example brand", "price":49.95,"rating":4.2,"reviews":18,"caption":"Example description","image":"https://example.com/watch.jpg"}
  ]
}
```

Only the query and item titles are required. Include product data and photos you have permission to store. Prices, ratings and reviews are optional and never required for forcing. For offline photos, supply data:image/jpeg;base64,... (or PNG, WebP, GIF); external HTTPS image URLs require network access unless otherwise cached. Files up to 40 MB are accepted, subject to device storage quota. Collections are stored in IndexedDB on this browser/device, not synced to another phone. Search the exact query (case-insensitive, normalized spacing) or select its saved collection, then choose any target. A saved target can be restored when its collection is on the device. Re-import the same collection on other devices before sharing a routine.

The online product fallback uses DummyJSON demo data, not Amazon's catalog. Third-party feeds are not affiliated with their sources. Offline installation caches the built-in assets; reconnect on first visit/updates. Instagram and Netflix were retired from active modes, source feeds, UI navigation and bundled media. Former routine configurations fall back to Market.

## Local development

Serve the repository via a local HTTP server, open the page in Chrome, and use responsive viewport testing at common iPhone widths. The force engine is in inertia-engine.mjs, built-in data in feeds.mjs, app state and input in app.mjs. The service worker manages the bundled offline cache.

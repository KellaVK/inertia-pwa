# Inertia PWA

An offline-capable progressive web app for kinetic-scroll magic routines, with mobile browsing experiences and a performer-only setup console.

## Skins & Shell Modes

- **Amazon** (`amazon.com` in iOS Safari) — Product search listings with real product photography, Prime badges, ratings, and live search when online.
- **Netflix** (Native iOS App or Safari) — Dark browse feed with real series posters and live search when online.
- **Google Images** (`google.com` in iOS Safari) — 2-column image search grid (or 1-column toggle) with live Wikipedia/Wikimedia image search when online.
- **Wikipedia** (`en.wikipedia.org` in iOS Safari) — Mobile article sections with real thumbnail boxes and live Wikipedia search when online.

In **iOS Safari** mode, the floating bottom URL pill and 5-icon Safari toolbar collapse smoothly as you scroll down and re-expand on scroll up. Tapping the bottom-right **Tabs** icon opens an iOS Safari Tab Switcher.

## Performer Setup

1. Open **Inertia Setup** discreetly:
   - In **iOS Safari** mode: long-press (`~0.8s`) the bottom URL pill or Bookmarks icon.
   - In **Netflix** mode: long-press `N Browse` at the top or **My Netflix** at the bottom-right.
   - On desktop/keyboard: press **Option+M** (`Alt+M`).
2. Select the **Feed** and searchable **Target**. The selected item is stored by ID and resolved from the current layout.
3. Use the **Triggers** tab to select a trigger. Tap **Arm & Return** when ready.
4. Expand **Saved routines** to manage presets or **Advanced settings** for scroll feel, diagnostics, test force and mode-specific options.

## Feed lengths

The bundled offline catalog has 18 shopping items, 18 streaming titles, 18 image results, and 16 encyclopedia entries. Online search can request up to 60 products, 40 streaming results, or 50 encyclopedia/image results (availability and image coverage vary).

Instagram is retired from active mode selection; earlier routine data is retained, and existing devices using that mode fall back to the shopping feed.

## Run Locally

```sh
python3 -m http.server 8766
```

Then open `http://localhost:8766/`.

# Inertia PWA

An offline-capable progressive web app implementing **Inertia** across realistic iPhone app and iOS Safari skins.

## Skins & Shell Modes

- **Instagram** (Native iOS App or Safari) — Profile & full-bleed photo feed with real photography.
- **Amazon** (`amazon.com` in iOS Safari) — Product search listings with real product photography, Prime badges, ratings, and live search when online.
- **Netflix** (Native iOS App or Safari) — Dark browse feed with real series posters and live search when online.
- **Google Images** (`google.com` in iOS Safari) — 2-column image search grid (or 1-column toggle) with live Wikipedia/Wikimedia image search when online.
- **Wikipedia** (`en.wikipedia.org` in iOS Safari) — Mobile article sections with real thumbnail boxes and live Wikipedia search when online.

In **iOS Safari** mode, the floating bottom URL pill and 5-icon Safari toolbar collapse smoothly as you scroll down and re-expand on scroll up. Tapping the bottom-right **Tabs** icon opens an iOS Safari Tab Switcher.

## Performer Setup

1. Open **Inertia Setup** discreetly:
   - In **iOS Safari** mode: long-press (`~0.8s`) the bottom URL pill or Bookmarks icon.
   - In **Instagram** mode: long-press `atlas.journal` at the top or the bottom-right Profile icon.
   - In **Netflix** mode: long-press `N Browse` at the top or **My Netflix** at the bottom-right.
   - On desktop/keyboard: press **Option+M** (`Alt+M`).
2. Select the **App / Website Skin**, **Shell Disguise** (`Auto`, `iOS Safari Bottom Bar`, or `Native iOS App`), and **Force Target** (stored by Item ID and dynamically resolved from rendered layout).
3. Choose a **Trigger** (`Swipe Count`, `Scroll to Top`, `Motion / Face-Down Flip`, `Hidden Corner Tap`, `Timed Fuse`, or `Remote / Watch Command`), tap **Arm & Return**, and hand the phone face-up to the spectator.

## Run Locally

```sh
python3 -m http.server 8766
```

Then open `http://localhost:8766/`.

import {
  CHANNELS as ALL_CHANNELS,
  getChannelItems,
  readFeedOverrides,
  writeFeedOverrides,
} from './feeds.mjs';
import {
  DEFAULT_CONFIG,
  InertiaSession,
  SCROLL_PROFILES,
  clamp,
  computeForceTrajectory,
  decodeMomentumPayload,
  encodeMomentumPayload,
  pickOptimalTargetY,
  resolveTargetScrollRange,
  sampleTrajectory,
} from './inertia-engine.mjs';

const CHANNELS = ALL_CHANNELS.filter(channel => ['amazon', 'google', 'wikipedia'].includes(channel.id));
const CONFIG_KEY = 'inertia-config-v2';
const ROUTINES_KEY = 'inertia-routines-v2';

const $ = id => document.getElementById(id);

const urlParams = new URLSearchParams(window.location.search);
const isRemoteMode = urlParams.has('remote');
const rawMomentumToken = urlParams.get('m');
const momentumToken = rawMomentumToken && CHANNELS.some(channel => channel.id === decodeMomentumPayload(rawMomentumToken)?.channel)
  ? rawMomentumToken : null;

const session = new InertiaSession(loadInitialConfig());
let feedOverrides = readFeedOverrides();
let savedRoutines = readSavedRoutines();
let momentumLocked = Boolean(momentumToken);
let inlineEditMode = false;
let currentItems = [];
let liveSearchItems = null;
let liveSearchQuery = '';
let shoppingPacks = new Map();
let packLoadComplete = false;
let searchSerial = 0;
let searchSource = '';
function queryKey(q) { return String(q || '').trim().toLowerCase().replace(/\s+/g,' '); }
function packDB() { return new Promise((resolve,reject)=>{const req=indexedDB.open('inertia-market-packs',1);req.onupgradeneeded=()=>req.result.createObjectStore('packs',{keyPath:'key'});req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);req.onblocked=()=>reject(new Error('Storage unavailable'));}); }
async function loadPacks(){try { const db=await packDB();const records=await new Promise((resolve,reject)=>{const req=db.transaction('packs').objectStore('packs').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});db.close();shoppingPacks=new Map(records.map(p=>[p.key,p])); }catch{}finally{packLoadComplete=true;}}
function restorePack(){if(session.config.channel!=='amazon')return;const p=[...shoppingPacks.values()].find(p=>p.items.some(i=>i.id===session.config.targetItemId));if(p){liveSearchItems=p.items;liveSearchQuery=p.query;searchSource='Saved collection';}}
function usePack(p){session.disarm();searchSerial++;session.updateConfig({channel:'amazon',targetItemId:p.items[Math.min(12,p.items.length-1)].id});liveSearchItems=p.items;liveSearchQuery=p.query;searchSource='Saved collection';renderChannel('amazon',true);}
async function importPack(raw){const query=typeof raw?.query==='string'?raw.query.trim().slice(0,120):'';const key=queryKey(query);if(!key||!Array.isArray(raw.items)||raw.items.length<1||raw.items.length>50)throw Error('Provide a query and 1–50 items.');const num=(v,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=max?v:undefined;const items=raw.items.map((i,n)=>{if(typeof i?.title!=='string'||!i.title.trim())throw Error('Every item needs a title.');return {id:'pack-'+encodeURIComponent(key)+'-'+(n+1),title:i.title.trim().slice(0,250),subtitle:String(i.subtitle||'').slice(0,100),caption:String(i.caption||'').slice(0,2000),image:typeof i.image==='string'&&/^(https:\/\/|data:image\/(jpeg|png|webp|gif);base64,)/i.test(i.image)?i.image:'',price:num(i.price,1e7),rating:num(i.rating,5),reviews:num(i.reviews,1e9)};});const p={key,query,items};const db=await packDB();try{await new Promise((resolve,reject)=>{const tx=db.transaction('packs','readwrite');tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);tx.objectStore('packs').put(p);});}finally{db.close();}shoppingPacks.set(key,p);return p;}


// Scroll state
let scrollY = 0;
let maxScroll = 0;
let velocity = 0; // px/ms (+ means scrolling down)
let mode = 'rest'; // 'rest' | 'dragging' | 'coast' | 'trajectory' | 'spring'
let activeTrajectory = null;
let trajectoryStartTime = 0;
let rafId = 0;
let lastFrameTime = 0;
let thumbFadeTimer = 0;
let safariCompact = false;

// Pointer drag tracking
let activePointerId = null;
let dragStartY = 0;
let dragStartX = 0;
let dragLastY = 0;
let dragMoved = false;
let downCardId = null;
let velocitySamples = [];
let wheelBurstTimer = 0;
let wheelDeltaAccum = 0;

// Motion flip tracking
let motionSeenFaceDown = false;
let motionListenerAttached = false;

// Remote channels
const localChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('inertia-remote-v1')
  : null;
let relayEventSource = null;

// DOM refs
const appShell = $('app-shell');
const remoteView = $('remote-view');
const skinHeaderInner = $('skin-header-inner');
const feedViewport = $('feed-viewport');
const feedTrack = $('feed-track');
const feedTopBlock = $('feed-top-block');
const feedList = $('feed-list');
const feedEndText = $('feed-end-text');
const safariChrome = $('safari-chrome');
const urlPill = $('url-pill');
const urlLabel = $('url-label');
const peekDot = $('peek-dot');
const scrollThumb = $('scroll-thumb');
const editBanner = $('edit-banner');
const exitEditBtn = $('exit-edit-btn');
const refreshBtn = $('refresh-btn');
const backToTopBtn = $('back-to-top-btn');
const cornerTriggerZone = $('corner-trigger-zone');
const detailDialog = $('detail-dialog');
const setupDialog = $('setup-dialog');
const tabsDialog = $('tabs-dialog');
const setupToast = $('setup-toast');
const globalToast = $('global-toast');

function loadInitialConfig() {
  let saved = {};
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {
    saved = {};
  }

  if (momentumToken) {
    const decoded = decodeMomentumPayload(momentumToken);
    if (decoded && typeof decoded === 'object') {
      return normalizeChannelConfig({ ...DEFAULT_CONFIG, ...saved, ...decoded });
    }
  }
  return normalizeChannelConfig({ ...DEFAULT_CONFIG, ...saved });
}

function normalizeChannelConfig(config) {
  if (CHANNELS.some(channel => channel.id === config.channel)) return config;
  return { ...config, channel: 'amazon', targetItemId: 'amz-13', shellMode: 'auto' };
}

function saveConfig() {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(session.config));
  } catch {
    // Ignore storage limits
  }
}

function readSavedRoutines() {
  try {
    const raw = localStorage.getItem(ROUTINES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function writeSavedRoutines() {
  try {
    localStorage.setItem(ROUTINES_KEY, JSON.stringify(savedRoutines));
  } catch {
    // Ignore
  }
}

function resolveShellType() { return 'safari'; }

function applyTheme() {
  document.documentElement.dataset.theme = session.config.theme || 'auto';
  const ch = CHANNELS.find(c => c.id === session.config.channel) ?? CHANNELS[0];
  const shell = resolveShellType(ch.id);
  appShell.dataset.channel = ch.id;
  appShell.dataset.shell = shell;
  document.title = ({amazon:'Market',google:'Image Finder',wikipedia:'Encyclopedia'})[ch.id];
}

function showGlobalToast(message) {
  globalToast.textContent = message;
  globalToast.hidden = false;
  clearTimeout(showGlobalToast.timer);
  showGlobalToast.timer = setTimeout(() => {
    globalToast.hidden = true;
  }, 2200);
}

function showSetupToast(message) {
  setupToast.textContent = message;
  clearTimeout(showSetupToast.timer);
  showSetupToast.timer = setTimeout(() => {
    setupToast.textContent = '';
  }, 2600);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

/* ---------------- Skin Rendering ---------------- */

function renderChannel(channelId, resetScroll = true) {
  const channel = CHANNELS.find(c => c.id === channelId) ?? CHANNELS[0];
  if (session.config.channel !== channel.id) {
    liveSearchItems = null;
    liveSearchQuery = ''; searchSource=''; searchSerial++;
  }
  session.updateConfig({ channel: channel.id });
  if (!liveSearchItems) restorePack();
  saveConfig();
  applyTheme();

  currentItems = liveSearchItems ?? getChannelItems(channel.id, feedOverrides);
  if (!currentItems.some(item => item.id === session.config.targetItemId)) {
    const fallback = currentItems[Math.min(12, currentItems.length - 1)]?.id ?? currentItems[0]?.id;
    if (fallback) {
      session.updateConfig({ targetItemId: fallback });
      saveConfig();
    }
  }

  urlLabel.textContent = ({amazon:'Market · Browse',google:'Image Finder · Results',wikipedia:'Encyclopedia · Index'})[channel.id];
  const shell = resolveShellType(channel.id);

  safariChrome.hidden = shell !== 'safari';

  renderSkinHeader(channel.id);
  renderSkinBody(channel.id);
  editBanner.hidden = !inlineEditMode;

  recalculateLayout();
  if (resetScroll) {
    setSafariCompact(false);
    setScrollY(0);
    velocity = 0;
    mode = 'rest';
  }
  syncSetupUI();
}

function renderSkinHeader(channelId) {
  if (channelId === 'amazon') {
    skinHeaderInner.innerHTML = `
      <div class="amz-header">
        <div class="amz-top-row">
          <div class="amz-logo">Market</div>
          <form id="skin-search-form" class="amz-search-form">
            <input id="skin-search-input" class="amz-search-input" type="search" value="${escapeAttr(liveSearchQuery)}" placeholder="Search products">
            <button class="amz-search-btn" type="submit" aria-label="Search products">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
            </button>
          </form>
        </div>
      </div>
    `;
    bindSkinSearchForm('amazon');
    return;
  }

  if (channelId === 'google') {
    skinHeaderInner.innerHTML = `
      <div class="gg-header">
        <div class="gg-logo-row"><span class="gg-wordmark">Image Finder</span></div>
        <form id="skin-search-form" class="gg-search-form">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          <input id="skin-search-input" class="gg-search-input" type="search" value="${escapeAttr(liveSearchQuery || 'world landmarks & photography')}" placeholder="Search images">
        </form>
        <div class="gg-tabs"><span class="gg-tab is-active">Images</span></div>
      </div>
    `;
    bindSkinSearchForm('google');
    return;
  }

  // Wikipedia
  skinHeaderInner.innerHTML = `
    <div class="wk-header">
      <div class="wk-left">
        <span aria-hidden="true">☰</span>
        <span class="wk-wordmark">Encyclopedia</span>
      </div>
      <form id="skin-search-form" class="wk-search-form">
        <input id="skin-search-input" class="wk-search-input" type="search" value="${escapeAttr(liveSearchQuery)}" placeholder="Find a topic">
      </form>
    </div>
  `;
  bindSkinSearchForm('wikipedia');
}

function renderSkinBody(channelId) {
  feedList.className = 'feed-list';
  feedTopBlock.innerHTML = '';

  if (channelId === 'amazon') {
    feedList.className = 'amz-list';
    feedTopBlock.innerHTML = `<div class="amz-results-note"><strong>${escapeHtml(liveSearchQuery || "Featured products")}</strong><div>${currentItems.length} results · ${escapeHtml(searchSource || "Curated examples")}</div></div>`;
    feedEndText.textContent = 'End of featured results';
  } else if (channelId === 'google') {
    const cols = Number(session.config.googleColumns) === 1 ? 1 : 2;
    feedList.className = `gg-list${cols === 1 ? ' is-single-col' : ''}`;
    feedEndText.textContent = 'Looks like you’ve reached the end';
  } else if (channelId === 'wikipedia') {
    feedList.className = 'wk-list';
    feedTopBlock.innerHTML = `
      <div class="wk-article-head">
        <h1 class="wk-article-title">${escapeHtml(liveSearchQuery ? `Results: ${liveSearchQuery}` : 'Notable World Landmarks')}</h1>
        <div class="wk-article-tabs">
          <span class="is-active">Article</span>
          <span>Talk</span>
        </div>
        <p class="wk-lead">Explore selected topics and reference articles.</p>
      </div>
    `;
    feedEndText.textContent = 'End of reference articles';
  }

  const fragment = document.createDocumentFragment();

  currentItems.forEach((item, index) => {
    const el = document.createElement('article');
    el.dataset.itemId = item.id;
    const editClass = inlineEditMode ? ' feed-card-edit-ring' : '';

    if (channelId === 'amazon') {
      el.className = `feed-card amz-card${editClass}`;
      const imgSrc=item.customImage || item.image;
      const price=typeof item.price==='number'&&Number.isFinite(item.price)?'$'+item.price.toFixed(2):'';
      const rating=typeof item.rating==='number'&&Number.isFinite(item.rating)?item.rating.toFixed(1):'';
      el.innerHTML=`<div class="amz-img-box">${imgSrc?`<img src="${escapeAttr(imgSrc)}" alt="${escapeAttr(item.title)}" loading="eager" decoding="async">`:'<span>No photo</span>'}</div><div class="amz-info">${item.subtitle?`<div class="amz-bought">${escapeHtml(item.subtitle)}</div>`:''}<h2 class="amz-title">${escapeHtml(item.title)}</h2>${rating?`<div class="amz-rating-row"><span class="amz-stars">★ ${rating}</span>${typeof item.reviews==='number'?`<span class="amz-reviews">(${item.reviews.toLocaleString()})</span>`:''}</div>`:''}${price?`<div class="amz-price-row"><span class="amz-price">${price}</span></div>`:''}</div>`;
    } else if (channelId === 'google') {
      el.className = `feed-card gg-card${editClass}`;
      const imgSrc = item.customImage || item.image || './assets/wiki-2.jpg';
      el.innerHTML = `
        <img class="gg-thumb" src="${escapeAttr(imgSrc)}" alt="${escapeAttr(item.title)}" loading="eager" decoding="async">
        <div class="gg-source">${escapeHtml(item.subtitle || 'images.google.com')}</div>
        <h2 class="gg-title">${escapeHtml(item.title)}</h2>
      `;
    } else {
      el.className = `feed-card wk-section${editClass}`;
      const imgSrc = item.customImage || item.image;
      el.innerHTML = `
        <h2 class="wk-sec-heading">${index + 1}. ${escapeHtml(item.title)}</h2>
        ${imgSrc ? `
          <figure class="wk-thumb-box">
            <img src="${escapeAttr(imgSrc)}" alt="${escapeAttr(item.title)}" loading="eager" decoding="async">
            <figcaption class="wk-thumb-cap">${escapeHtml(item.subtitle || item.title)}</figcaption>
          </figure>
        ` : ''}
        <p class="wk-para">${escapeHtml(item.caption || '')}</p>
      `;
    }

    el.querySelectorAll('img').forEach(img => {
      if (!img.complete) {
        img.addEventListener('load', recalculateLayout, { once: true });
      }
    });

    fragment.appendChild(el);
  });

  feedList.replaceChildren(fragment);
}

/* ---------------- Live Online Search (Optional Enhancement) ---------------- */

function bindSkinSearchForm(channelId) {
  const form = $('skin-search-form');
  const input = $('skin-search-input');
  if (!form || !input) return;

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (session.status==='armed') return;
    const requestId=++searchSerial;
    const query=input.value.trim();
    const pack=channelId==='amazon'?shoppingPacks.get(queryKey(query)):null;
    if(pack){usePack(pack);return;}
    if (!query) {
      liveSearchItems = null;
      liveSearchQuery = ''; searchSource='';
      session.updateConfig({targetItemId:getChannelItems(channelId,feedOverrides)[0]?.id});
      renderChannel(channelId,true);
      return;
    }

    try {
      let fetched = null;
      if (channelId === 'amazon') {
        const res = await fetch(`https://dummyjson.com/products/search?q=${encodeURIComponent(query)}&limit=60`).then(r => r.json());
        if (res.products?.length) {
          fetched = res.products.map((p, idx) => ({
            id: `live-amz-${p.id ?? idx}`,
            title: p.title,
            subtitle: p.brand || p.category,
            price: p.price,
            rating: p.rating,
            reviews: Array.isArray(p.reviews)?p.reviews.length:undefined,
            caption: p.description,
            image: p.thumbnail,
          }));
        }
      } else if (channelId === 'google' || channelId === 'wikipedia') {
        const res = await fetch(
          `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=50&prop=pageimages|extracts&exintro=1&explaintext=1&exsentences=2&pithumbsize=480&format=json&origin=*`
        ).then(r => r.json());
        const pages = Object.values(res?.query?.pages || {}).filter(p => p.thumbnail?.source);
        if (pages.length) {
          fetched = pages.map((p, idx) => ({
            id: `live-wk-${p.pageid ?? idx}`,
            title: p.title,
            subtitle: channelId === 'google' ? 'en.wikipedia.org' : 'Wikipedia Entry',
            caption: p.extract || '',
            image: p.thumbnail.source,
          }));
        }
      }

      if(requestId!==searchSerial||channelId!==session.config.channel||session.status==='armed') return;
      if (fetched && fetched.length) {
        liveSearchQuery=query;searchSource=channelId==='amazon'?'Demo catalog':'Wikipedia results';
        liveSearchItems = fetched.slice(0,50);
        session.updateConfig({ targetItemId: fetched[Math.min(6, fetched.length - 1)].id });
        renderChannel(channelId, true);
      } else {
        showGlobalToast('No live results — showing curated feed');
      }
    } catch {
      showGlobalToast('Offline — using cached results');
    }
  });
}

/* ---------------- Layout Resolution & Scroll Math ---------------- */

function recalculateLayout() {
  const viewportHeight = feedViewport.clientHeight;
  const trackHeight = feedTrack.scrollHeight;
  maxScroll = Math.max(0, trackHeight - viewportHeight);

  if (mode !== 'dragging' && mode !== 'spring') {
    scrollY = clamp(scrollY, 0, maxScroll);
  }

  if (mode === 'trajectory' && activeTrajectory) {
    const updated = resolveTargetOffsetById(session.config.targetItemId);
    if (updated) {
      activeTrajectory.targetY = updated.idealY;
    }
  }

  applyTrackTransform();
  updateTelemetry();
}

function resolveTargetOffsetById(itemId) {
  const card = feedList.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
  if (!card) return null;
  const viewportHeight = feedViewport.clientHeight;
  const itemTop = card.offsetTop;
  const itemHeight = card.offsetHeight;
  return resolveTargetScrollRange({
    itemTop,
    itemHeight,
    viewportHeight,
    maxScroll,
    headerOffset: 0,
    preferredOffsetRatio: 0.44,
  });
}

const layoutObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver(() => recalculateLayout())
  : null;

function setSafariCompact(compact) {
  if (resolveShellType(session.config.channel) !== 'safari') compact = false;
  if (safariCompact === compact) return;
  safariCompact = compact;
  safariChrome.classList.toggle('is-compact', compact);
  recalculateLayout();
}

function setScrollY(y) {
  const prev = scrollY;
  scrollY = y;
  applyTrackTransform();
  showScrollThumb();

  // Mimic real iOS Safari bottom toolbar collapse when scrolling down
  const delta = y - prev;
  if (y <= 16) {
    setSafariCompact(false);
  } else if (delta > 3 && y > 64) {
    setSafariCompact(true);
  } else if (delta < -6) {
    setSafariCompact(false);
  }
}

function applyTrackTransform() {
  feedTrack.style.transform = `translate3d(0, ${(-scrollY).toFixed(2)}px, 0)`;

  const viewportHeight = feedViewport.clientHeight;
  const trackHeight = feedTrack.scrollHeight;
  if (trackHeight > viewportHeight && maxScroll > 0) {
    const ratio = viewportHeight / trackHeight;
    const thumbHeight = Math.max(30, viewportHeight * ratio);
    const travel = Math.max(1, viewportHeight - thumbHeight - 12);
    const progress = clamp(scrollY / maxScroll, 0, 1);
    scrollThumb.style.height = `${thumbHeight.toFixed(1)}px`;
    scrollThumb.style.transform = `translate3d(0, ${(progress * travel).toFixed(1)}px, 0)`;
  } else {
    scrollThumb.style.opacity = '0';
  }
}

function showScrollThumb() {
  if (maxScroll <= 0) return;
  scrollThumb.classList.add('is-visible');
  clearTimeout(thumbFadeTimer);
  thumbFadeTimer = setTimeout(() => {
    scrollThumb.classList.remove('is-visible');
  }, 650);
}

/* ---------------- Physics & Commit Engine ---------------- */

function ensureAnimationLoop() {
  if (rafId) return;
  lastFrameTime = performance.now();
  rafId = requestAnimationFrame(stepAnimation);
}

function stopAnimationLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function stepAnimation(now) {
  const dt = Math.min(40, Math.max(1, now - lastFrameTime));
  lastFrameTime = now;

  if (mode === 'trajectory' && activeTrajectory) {
    const elapsed = now - trajectoryStartTime;
    const { y, done } = sampleTrajectory(activeTrajectory, elapsed);
    setScrollY(clamp(y, 0, maxScroll));
    updateTelemetry();

    if (done) {
      mode = 'rest';
      velocity = 0;
      activeTrajectory = null;
      stopAnimationLoop();
      session.completeCommit();
      if (session.config.haptics && navigator.vibrate) {
        navigator.vibrate(8);
      }
      syncSetupUI();
      return;
    }
    rafId = requestAnimationFrame(stepAnimation);
    return;
  }

  if (mode === 'coast') {
    const profile = SCROLL_PROFILES[session.config.scrollFeel] ?? SCROLL_PROFILES.standard;
    const decay = Math.exp(-dt / profile.tauMs);
    const nextVelocity = velocity * decay;
    const avgVelocity = (velocity + nextVelocity) * 0.5;
    let nextY = scrollY + avgVelocity * dt;
    velocity = nextVelocity;

    if (nextY < 0) {
      nextY = 0;
      velocity = 0;
      setScrollY(0);
      mode = 'rest';
      stopAnimationLoop();
      checkScrollTopTrigger();
      return;
    }

    if (nextY > maxScroll) {
      nextY = maxScroll;
      velocity = 0;
      setScrollY(maxScroll);
      mode = 'rest';
      stopAnimationLoop();
      return;
    }

    setScrollY(nextY);
    updateTelemetry();

    if (Math.abs(velocity) < 0.015) {
      velocity = 0;
      mode = 'rest';
      stopAnimationLoop();
      if (scrollY <= 2) checkScrollTopTrigger();
      return;
    }

    rafId = requestAnimationFrame(stepAnimation);
    return;
  }

  if (mode === 'spring') {
    const targetBound = scrollY < 0 ? 0 : maxScroll;
    const diff = targetBound - scrollY;
    const nextY = scrollY + diff * Math.min(1, dt * 0.018);
    setScrollY(nextY);
    if (Math.abs(diff) < 0.5) {
      setScrollY(targetBound);
      mode = 'rest';
      velocity = 0;
      stopAnimationLoop();
      if (targetBound === 0) checkScrollTopTrigger();
      return;
    }
    rafId = requestAnimationFrame(stepAnimation);
    return;
  }

  stopAnimationLoop();
}

function triggerCommit(source, releaseVelocity = velocity) {
  if (session.status !== 'armed') return false;
  const range = resolveTargetOffsetById(session.config.targetItemId);
  if (!range) return false;

  const targetY = pickOptimalTargetY({
    startY: scrollY,
    velocity: releaseVelocity,
    range,
    scrollFeel: session.config.scrollFeel,
  });

  if (!session.commitTarget(source)) return false;

  activeTrajectory = computeForceTrajectory({
    startY: scrollY,
    targetY,
    velocity: releaseVelocity,
    scrollFeel: session.config.scrollFeel,
    allowRedirect: source !== 'swipe-count' || !session.config.directionGuard,
  });
  trajectoryStartTime = performance.now();
  mode = 'trajectory';
  syncSetupUI();
  ensureAnimationLoop();
  return true;
}

function checkScrollTopTrigger() {
  if (session.status === 'armed' && session.config.triggerType === 'scroll-top' && scrollY <= 2) {
    triggerCommit('scroll-top', 0.35);
  }
}

/* ---------------- Pointer, Wheel & Keyboard Input ---------------- */

function recordVelocitySample(y, time) {
  velocitySamples.push({ y, time });
  const cutoff = time - 95;
  while (velocitySamples.length > 2 && velocitySamples[0].time < cutoff) {
    velocitySamples.shift();
  }
}

function computeReleaseVelocity() {
  if (velocitySamples.length < 2) return 0;
  const first = velocitySamples[0];
  const last = velocitySamples[velocitySamples.length - 1];
  const dt = last.time - first.time;
  if (dt < 8) return 0;
  const fingerVelocity = (last.y - first.y) / dt;
  return clamp(-fingerVelocity, -5.2, 5.2);
}

feedViewport.addEventListener('pointerdown', event => {
  if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  if (activePointerId !== null) return;
  if (mode === 'trajectory') return;

  activePointerId = event.pointerId;
  downCardId = event.target.closest('.feed-card')?.dataset.itemId ?? null;
  stopAnimationLoop();

  dragStartY = event.clientY;
  dragStartX = event.clientX;
  dragLastY = event.clientY;
  dragMoved = false;
  velocity = 0;
  mode = 'dragging';
  velocitySamples = [{ y: event.clientY, time: performance.now() }];
});

feedViewport.addEventListener('pointermove', event => {
  if (event.pointerId !== activePointerId) return;
  const dy = event.clientY - dragLastY;
  dragLastY = event.clientY;

  if (!dragMoved && Math.hypot(event.clientX - dragStartX, event.clientY - dragStartY) > 7) {
    dragMoved = true;
    try {
      feedViewport.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable
    }
  }

  if (!dragMoved) return;

  let nextY = scrollY - dy;
  if (nextY < 0 || nextY > maxScroll) {
    nextY = scrollY - dy * 0.35;
  }

  setScrollY(nextY);
  recordVelocitySample(event.clientY, performance.now());
  updateTelemetry();
});

function handlePointerRelease(event) {
  if (event.pointerId !== activePointerId) return;
  const tappedCardId = downCardId;
  activePointerId = null;
  downCardId = null;

  if (!dragMoved) {
    mode = 'rest';
    const cardId = tappedCardId ?? event.target.closest('.feed-card')?.dataset.itemId;
    if (cardId) handleCardTap(cardId);
    return;
  }

  if (scrollY < 0 || scrollY > maxScroll) {
    if (scrollY < -28 && session.status === 'armed' && session.config.triggerType === 'scroll-top') {
      setScrollY(0);
      triggerCommit('scroll-top', 0.4);
      return;
    }
    mode = 'spring';
    ensureAnimationLoop();
    return;
  }

  const releaseVel = computeReleaseVelocity();
  velocity = releaseVel;

  const targetRange = resolveTargetOffsetById(session.config.targetItemId);
  const targetY = targetRange ? targetRange.idealY : scrollY;

  if (session.status === 'armed') {
    const decision = session.recordSwipeRelease({
      velocity: releaseVel,
      currentY: scrollY,
      targetY,
    });
    syncSetupUI();

    if (decision.shouldCommit) {
      triggerCommit(decision.reason, releaseVel);
      return;
    }
  }

  if (Math.abs(releaseVel) >= 0.04) {
    mode = 'coast';
    ensureAnimationLoop();
  } else {
    mode = 'rest';
    if (scrollY <= 2) checkScrollTopTrigger();
  }
}

feedViewport.addEventListener('pointerup', handlePointerRelease);
feedViewport.addEventListener('pointercancel', handlePointerRelease);

feedViewport.addEventListener('wheel', event => {
  event.preventDefault();
  if (mode === 'trajectory') return;

  stopAnimationLoop();
  const delta = event.deltaY;
  const nextY = clamp(scrollY + delta, 0, maxScroll);
  setScrollY(nextY);
  wheelDeltaAccum += delta;
  velocity = clamp(delta / 16, -3.5, 3.5);
  updateTelemetry();

  if (scrollY <= 2 && delta < 0) {
    checkScrollTopTrigger();
  }

  clearTimeout(wheelBurstTimer);
  wheelBurstTimer = setTimeout(() => {
    const gestureVel = clamp(wheelDeltaAccum / 240, -3.0, 3.0);
    wheelDeltaAccum = 0;

    if (session.status === 'armed' && Math.abs(gestureVel) >= 0.06) {
      const range = resolveTargetOffsetById(session.config.targetItemId);
      const decision = session.recordSwipeRelease({
        velocity: gestureVel,
        currentY: scrollY,
        targetY: range ? range.idealY : scrollY,
      });
      syncSetupUI();
      if (decision.shouldCommit) {
        triggerCommit(decision.reason, gestureVel);
        return;
      }
    }
    velocity = 0;
  }, 150);
}, { passive: false });

/* ---------------- Card Tap & Detail / Edit ---------------- */

function handleCardTap(itemId) {
  const item = currentItems.find(entry => entry.id === itemId);
  if (!item) return;

  if (inlineEditMode) {
    session.updateConfig({ targetItemId: item.id });
    saveConfig();
    openSetupDialog('edit');
    return;
  }

  openDetailDialog(item);
}

function openDetailDialog(item) {
  const ch = session.config.channel;
  $('detail-tag').textContent = CHANNELS.find(c => c.id === ch)?.label || 'Details';
  $('detail-title').textContent = item.title;
  $('detail-subtitle').textContent = item.subtitle || '';
  $('detail-meta').textContent = ch === 'amazon' ? [typeof item.price==='number'?'
  $('detail-caption').textContent = item.caption || '';

  const imgSrc = item.customImage || item.image;
  $('detail-media').innerHTML = imgSrc
    ? `<img src="${escapeAttr(imgSrc)}" alt="${escapeAttr(item.title)}">`
    : '';

  $('detail-save-btn').textContent = ch === 'amazon' ? 'Save item' : 'Save';
  detailDialog.showModal();
}

$('detail-save-btn').addEventListener('click', () => {
  const ch = session.config.channel;
  $('detail-save-btn').textContent = 'Saved ✓';
  showGlobalToast('Saved');
});

/* ---------------- Discreet Setup Entry & Chrome ---------------- */

function attachLongPress(el, onTrigger) {
  if (!el) return;
  let timer = 0;
  let tapCount = 0;
  let tapResetTimer = 0;

  el.addEventListener('pointerdown', event => {
    if (event.button && event.button !== 0) return;

    if (momentumLocked) {
      tapCount += 1;
      clearTimeout(tapResetTimer);
      tapResetTimer = setTimeout(() => { tapCount = 0; }, 1400);
      if (tapCount >= 4) {
        tapCount = 0;
        momentumLocked = false;
        onTrigger();
      }
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(() => {
      onTrigger();
    }, 800);
  });

  const cancel = () => clearTimeout(timer);
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('pointerleave', cancel);
}

attachLongPress(urlPill, () => openSetupDialog());
attachLongPress($('nav-bookmarks'), () => openSetupDialog());


// Safari Tabs Switcher
$('nav-tabs').addEventListener('click', () => {
  const grid = $('safari-tabs-grid');
  grid.replaceChildren(...CHANNELS.map(ch => {
    const items = getChannelItems(ch.id, feedOverrides);
    const previewImg = items[0]?.image || './assets/wiki-2.jpg';
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `safari-tab-card${ch.id === session.config.channel ? ' is-current' : ''}`;
    card.innerHTML = `
      <img src="${escapeAttr(previewImg)}" alt="" aria-hidden="true">
      <div class="safari-tab-meta">
        <strong>${escapeHtml(ch.label)}</strong>
        <span>${escapeHtml(ch.domain)}</span>
      </div>
    `;
    card.addEventListener('click', () => {
      tabsDialog.close();
      renderChannel(ch.id, true);
    });
    return card;
  }));
  tabsDialog.showModal();
});

$('nav-bookmarks').addEventListener('click', () => showGlobalToast('Bookmarks'));
$('nav-share').addEventListener('click', async () => {
  const channel = CHANNELS.find(c => c.id === session.config.channel) ?? CHANNELS[0];
  if (navigator.share) {
    try {
      await navigator.share({ title: channel.label, url: window.location.href });
    } catch {
      // Cancelled
    }
  } else {
    showGlobalToast(channel.domain);
  }
});

$('nav-back').addEventListener('click', () => cycleChannel(-1));
$('nav-forward').addEventListener('click', () => cycleChannel(1));

function cycleChannel(step) {
  const idx = CHANNELS.findIndex(c => c.id === session.config.channel);
  const next = CHANNELS[(idx + step + CHANNELS.length) % CHANNELS.length];
  renderChannel(next.id, true);
}

function scrollSmoothlyToTop() {
  stopAnimationLoop();
  activeTrajectory = computeForceTrajectory({
    startY: scrollY,
    targetY: 0,
    velocity: 0,
    scrollFeel: 'snappy',
  });
  trajectoryStartTime = performance.now();
  mode = 'trajectory';
  ensureAnimationLoop();
}

refreshBtn.addEventListener('click', event => {
  event.stopPropagation();
  if (session.status === 'armed' && session.config.triggerType === 'scroll-top') {
    triggerCommit('scroll-top', 0.35);
    return;
  }
  scrollSmoothlyToTop();
});

backToTopBtn.addEventListener('click', scrollSmoothlyToTop);

cornerTriggerZone.addEventListener('click', () => {
  if (session.status === 'armed' && session.config.triggerType === 'corner-tap') {
    triggerCommit('corner-tap', velocity);
  }
});

window.addEventListener('keydown', event => {
  if (event.altKey && (event.key === 'm' || event.key === 'M' || event.code === 'KeyM')) {
    event.preventDefault();
    if (setupDialog.open) {
      setupDialog.close();
    } else {
      openSetupDialog();
    }
    return;
  }

  if (setupDialog.open || detailDialog.open || tabsDialog.open) return;
  if (event.altKey && event.code === 'KeyA' && !event.repeat && !momentumLocked) { event.preventDefault(); armPreparedRoutine(); return; }

  if (event.key === 'Escape' && session.status === 'armed') {
    session.disarm();
    syncSetupUI();
    return;
  }

  if ((event.key === ' ' || event.key === 'Enter') && session.status === 'armed') {
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
    event.preventDefault();
    triggerCommit('keyboard', velocity);
  }
});

function handleDeviceOrientation(event) {
  if (session.status !== 'armed' || session.config.triggerType !== 'motion-flip') return;
  const beta = typeof event.beta === 'number' ? Math.abs(event.beta) : 0;
  if (beta > 115) {
    motionSeenFaceDown = true;
  } else if (motionSeenFaceDown && beta < 75) {
    motionSeenFaceDown = false;
    triggerCommit('motion-flip', velocity);
  }
}

function attachMotionListener() {
  if (motionListenerAttached) return;
  window.addEventListener('deviceorientation', handleDeviceOrientation);
  motionListenerAttached = true;
}

$('enable-motion-btn').addEventListener('click', async () => {
  const statusEl = $('motion-status-text');
  try {
    if (typeof DeviceOrientationEvent !== 'undefined'
      && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const result = await DeviceOrientationEvent.requestPermission();
      if (result !== 'granted') {
        statusEl.textContent = 'Permission declined by browser.';
        return;
      }
    }
    attachMotionListener();
    statusEl.textContent = 'Motion flip sensor active.';
  } catch {
    statusEl.textContent = 'Motion sensor unavailable on this device.';
  }
});

/* ---------------- Performer Setup Console ---------------- */

function openSetupDialog(initialTab = 'force') {
  switchSetupTab(initialTab);
  syncSetupUI();
  setupDialog.showModal();
}

function switchSetupTab(panelName) {
  document.querySelectorAll('.setup-tab').forEach(tab => {
    const active = tab.dataset.panel === panelName;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.setup-panel').forEach(panel => {
    panel.hidden = panel.dataset.panel !== panelName;
  });
}

document.querySelectorAll('.setup-tab').forEach(tab => {
  tab.addEventListener('click', () => switchSetupTab(tab.dataset.panel));
});

function syncSetupUI() {
  const { config, status, swipesUsed, lastCommitSource } = session;
  $('setup-status-pill').textContent = status.toUpperCase();
  $('setup-status-pill').dataset.state = status;

  peekDot.hidden = !config.peekDot;
  peekDot.dataset.armed = String(status === 'armed');

  $('setup-channel').value = config.channel;
  $('setup-google-cols').closest('.field-row').hidden = config.channel !== 'google';
  $('disarm-btn').hidden = status === 'idle';
  $('setup-shell-mode').value = config.shellMode || 'auto';
  $('setup-google-cols').value = String(config.googleColumns || 2);
  $('setup-feel').value = config.scrollFeel;
  $('setup-theme').value = config.theme;
  $('setup-peek-dot').checked = Boolean(config.peekDot);
  $('setup-haptics').checked = Boolean(config.haptics);
  $('setup-trigger-type').value = config.triggerType;
  $('setup-swipe-count').value = String(config.swipeCount);
  $('swipe-count-readout').textContent = String(config.swipeCount);
  $('setup-direction-guard').checked = Boolean(config.directionGuard);
  $('setup-timed-delay').value = String(Math.round((config.timedDelayMs || 4000) / 1000));
  $('setup-remote-room').value = config.remoteRoom || '';

  $('swipe-count-options').hidden = config.triggerType !== 'swipe-count';
  $('timed-options').hidden = config.triggerType !== 'timed';
  $('motion-options').hidden = config.triggerType !== 'motion-flip';
  $('remote-options').hidden = config.triggerType !== 'remote';

  $('tel-swipes').textContent = String(swipesUsed);
  $('tel-source').textContent = lastCommitSource || '—';

  renderTargetPicker();
  syncItemEditorForm();
  renderSavedRoutines();
  updateTelemetry();
}

function updateTelemetry() {
  const telScroll = $('tel-scroll');
  const telTarget = $('tel-target');
  if (!telScroll || !telTarget) return;
  telScroll.textContent = `${Math.round(scrollY)} px`;
  const range = resolveTargetOffsetById(session.config.targetItemId);
  telTarget.textContent = range ? `${Math.round(range.idealY)} px` : '—';
}

function renderTargetPicker() {
  const query = $('setup-target-search').value.trim().toLowerCase();
  const list = $('target-picker-list');
  const items = (liveSearchItems ?? getChannelItems(session.config.channel, feedOverrides)).filter(item => (
    !query || item.title.toLowerCase().includes(query) || item.id.toLowerCase().includes(query)
  ));

  const frag = document.createDocumentFragment();
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `target-option${item.id === session.config.targetItemId ? ' is-selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(item.id === session.config.targetItemId));
    const thumb = item.customImage || item.image || ''; 
    btn.innerHTML = `
      ${thumb ? `<img class="target-thumb" src="${escapeAttr(thumb)}" alt="" aria-hidden="true">` : ""}
      <span class="target-option-text">
        <span class="target-option-title">${escapeHtml(item.title)}</span>
        <span class="target-option-id">${escapeHtml(item.subtitle || '')}</span>
      </span>
    `;
    btn.addEventListener('click', () => {
      session.updateConfig({ targetItemId: item.id });
      saveConfig();
      syncSetupUI();
    });
    frag.appendChild(btn);
  }
  list.replaceChildren(frag);
}

$('setup-target-search').addEventListener('input', renderTargetPicker);
$('setup-channel').addEventListener('change', event => renderChannel(event.target.value, true));
$('setup-shell-mode').addEventListener('change', event => {
  session.updateConfig({ shellMode: event.target.value });
  saveConfig();
  renderChannel(session.config.channel, false);
});
$('setup-google-cols').addEventListener('change', event => {
  session.updateConfig({ googleColumns: Number(event.target.value) });
  saveConfig();
  renderChannel(session.config.channel, false);
});
$('setup-feel').addEventListener('change', event => {
  session.updateConfig({ scrollFeel: event.target.value });
  saveConfig();
});
$('setup-theme').addEventListener('change', event => {
  session.updateConfig({ theme: event.target.value });
  saveConfig();
  applyTheme();
});
$('setup-peek-dot').addEventListener('change', event => {
  session.updateConfig({ peekDot: event.target.checked });
  saveConfig();
  syncSetupUI();
});
$('setup-haptics').addEventListener('change', event => {
  session.updateConfig({ haptics: event.target.checked });
  saveConfig();
});
$('setup-trigger-type').addEventListener('change', event => {
  session.updateConfig({ triggerType: event.target.value });
  saveConfig();
  if (event.target.value === 'motion-flip') attachMotionListener();
  syncSetupUI();
});
$('setup-swipe-count').addEventListener('input', event => {
  const count = Number(event.target.value);
  session.updateConfig({ swipeCount: count });
  $('swipe-count-readout').textContent = String(count);
  saveConfig();
});
$('setup-direction-guard').addEventListener('change', event => {
  session.updateConfig({ directionGuard: event.target.checked });
  saveConfig();
});
$('setup-timed-delay').addEventListener('change', event => {
  const sec = clamp(Number(event.target.value) || 4, 1, 30);
  session.updateConfig({ timedDelayMs: sec * 1000 });
  saveConfig();
});
$('setup-remote-room').addEventListener('change', event => {
  session.updateConfig({ remoteRoom: event.target.value.trim() });
  saveConfig();
  connectRelayRoom();
});

function armPreparedRoutine() {
  if (!packLoadComplete || session.status === 'armed' || !currentItems.some(item => item.id === session.config.targetItemId)) return false;
  motionSeenFaceDown = false;
  if (session.config.triggerType === 'motion-flip') attachMotionListener();
  session.arm();
  syncSetupUI();
  return true;
}
$('arm-routine-btn').addEventListener('click', () => {
  if (armPreparedRoutine() || session.status === 'armed') setupDialog.close();
});
// Three short taps confined to the left address control. Long press still opens setup.
let armTapTimes = [];
let armDown = null;
urlPill.addEventListener('pointerdown', event => {
  if (event.target.closest('.safari-aa') && event.isPrimary && event.button === 0) {
    armDown = { t: performance.now(), x: event.clientX, y: event.clientY };
  } else { armDown = null; armTapTimes = []; }
});
urlPill.addEventListener('pointercancel', () => { armDown = null; armTapTimes = []; });
urlPill.addEventListener('pointerup', event => {
  const down = armDown; armDown = null;
  if (!down || momentumLocked || setupDialog.open || detailDialog.open || tabsDialog.open || !event.target.closest('.safari-aa')) return;
  const now = performance.now();
  if (now - down.t > 300 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 10) { armTapTimes = []; return; }
  armTapTimes = armTapTimes.filter(t => now - t <= 1000);
  armTapTimes.push(now);
  if (armTapTimes.length === 3) {
    armTapTimes = [];
    if (armPreparedRoutine() && session.config.haptics) navigator.vibrate?.(15);
  }
});

$('test-commit-btn').addEventListener('click', () => {
  if (session.status !== 'armed') session.arm();
  setupDialog.close();
  requestAnimationFrame(() => {
    triggerCommit('manual-test', 0.9);
  });
});

$('disarm-btn').addEventListener('click', () => {
  session.disarm();
  syncSetupUI();
  showSetupToast('Routine disarmed');
});

/* ---------------- Saved Routines ---------------- */

function renderSavedRoutines() {
  const container = $('saved-routines-list');
  const activeRoutines = savedRoutines.filter(routine => CHANNELS.some(channel => channel.id === routine.config.channel));
  if (!activeRoutines.length) {
    container.innerHTML = '<p class="hint-text">No saved routines yet.</p>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const routine of activeRoutines) {
    const row = document.createElement('div');
    row.className = 'routine-chip';
    row.innerHTML = `
      <div class="routine-chip-info">
        <span class="routine-chip-name">${escapeHtml(routine.name)}</span>
        <span class="routine-chip-meta">${escapeHtml(routine.config.channel)} · ${escapeHtml(routine.config.targetItemId)} · ${escapeHtml(routine.config.triggerType)}</span>
      </div>
      <div class="routine-chip-actions">
        <button type="button" data-action="load">Load</button>
        <button type="button" data-action="delete">✕</button>
      </div>
    `;
    row.querySelector('[data-action="load"]').addEventListener('click', () => {
      liveSearchItems = null; liveSearchQuery=''; searchSource='';
      if(String(routine.config.targetItemId).startsWith('pack-')&&![...shoppingPacks.values()].some(p=>p.items.some(i=>i.id===routine.config.targetItemId))){showSetupToast('Import the routine collection first');return;}
      session.updateConfig(routine.config);
      saveConfig();
      renderChannel(session.config.channel, true);
      showSetupToast(`Loaded "${routine.name}"`);
    });
    row.querySelector('[data-action="delete"]').addEventListener('click', () => {
      savedRoutines = savedRoutines.filter(r => r.id !== routine.id);
      writeSavedRoutines();
      renderSavedRoutines();
    });
    frag.appendChild(row);
  }
  container.replaceChildren(frag);
}

$('save-routine-btn').addEventListener('click', () => {
  const input = $('routine-name-input');
  const name = input.value.trim();
  if (!name) {
    showSetupToast('Enter a routine name first');
    return;
  }
  savedRoutines.unshift({
    id: `rtn-${Date.now()}`,
    name,
    config: { ...session.config },
  });
  savedRoutines = savedRoutines.slice(0, 20);
  writeSavedRoutines();
  input.value = '';
  renderSavedRoutines();
  showSetupToast(`Saved "${name}"`);
});

/* ---------------- Edit Mode ---------------- */

function syncItemEditorForm() {
  const item = currentItems.find(entry => entry.id === session.config.targetItemId);
  if (!item) return;
  $('editor-item-id').textContent = item.id;
  $('edit-title').value = item.title || '';
  $('edit-subtitle').value = item.subtitle || '';
  $('edit-meta').value = item.price != null ? String(item.price) : (item.meta || '');
  $('edit-caption').value = item.caption || '';
}

function downscaleImageToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const maxDim = 900;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

$('item-editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const channelId = session.config.channel;
  const itemId = session.config.targetItemId;

  const metaVal = $('edit-meta').value.trim();
  const patch = {
    title: $('edit-title').value.trim(),
    subtitle: $('edit-subtitle').value.trim(),
    caption: $('edit-caption').value.trim(),
  };
  if (channelId === 'amazon' && metaVal && !Number.isNaN(Number(metaVal))) {
    patch.price = Number(metaVal);
  } else {
    patch.meta = metaVal;
  }

  const fileInput = $('edit-image-file');
  if (fileInput.files && fileInput.files[0]) {
    try {
      patch.customImage = await downscaleImageToDataUrl(fileInput.files[0]);
      fileInput.value = '';
    } catch {
      showSetupToast('Could not read image file');
    }
  }

  feedOverrides[channelId] = feedOverrides[channelId] ?? { edited: {}, custom: [] };
  if (itemId.startsWith('custom-')) {
    const customList = feedOverrides[channelId].custom;
    const idx = customList.findIndex(entry => entry.id === itemId);
    if (idx >= 0) customList[idx] = { ...customList[idx], ...patch };
  } else {
    feedOverrides[channelId].edited[itemId] = {
      ...(feedOverrides[channelId].edited[itemId] ?? {}),
      ...patch,
    };
  }

  writeFeedOverrides(feedOverrides);
  renderChannel(channelId, false);
  showSetupToast(`Updated ${itemId}`);
});

$('clear-custom-image-btn').addEventListener('click', () => {
  const channelId = session.config.channel;
  const itemId = session.config.targetItemId;
  if (feedOverrides[channelId]?.edited?.[itemId]) {
    delete feedOverrides[channelId].edited[itemId].customImage;
    writeFeedOverrides(feedOverrides);
    renderChannel(channelId, false);
    showSetupToast('Custom photo cleared');
  }
});

$('add-custom-item-btn').addEventListener('click', () => {
  const title = $('add-item-title').value.trim();
  if (!title) {
    showSetupToast('Enter a title for the new item');
    return;
  }
  const subtitle = $('add-item-subtitle').value.trim();
  const channelId = session.config.channel;
  const fallbackImg = currentItems[0]?.image || './assets/wiki-2.jpg';
  const newItem = {
    id: `custom-${Date.now().toString(36)}`,
    title,
    subtitle: subtitle || 'Featured',
    meta: '4,102 likes',
    price: 49.99,
    rating: 4.8,
    reviews: 412,
    tag: '',
    caption: '',
    image: fallbackImg,
  };

  feedOverrides[channelId] = feedOverrides[channelId] ?? { edited: {}, custom: [] };
  feedOverrides[channelId].custom.push(newItem);
  writeFeedOverrides(feedOverrides);

  $('add-item-title').value = '';
  $('add-item-subtitle').value = '';
  session.updateConfig({ targetItemId: newItem.id });
  saveConfig();
  renderChannel(channelId, false);
  showSetupToast(`Added & targeted ${newItem.id}`);
});

$('toggle-inline-edit-btn').addEventListener('click', () => {
  inlineEditMode = !inlineEditMode;
  $('toggle-inline-edit-btn').textContent = inlineEditMode
    ? 'Disable Tap-to-Edit'
    : 'Enable Tap-to-Edit';
  renderChannel(session.config.channel, false);
  if (inlineEditMode) setupDialog.close();
});

exitEditBtn.addEventListener('click', () => {
  inlineEditMode = false;
  $('toggle-inline-edit-btn').textContent = 'Enable Tap-to-Edit';
  renderChannel(session.config.channel, false);
});

$('reset-feed-edits-btn').addEventListener('click', () => {
  delete feedOverrides[session.config.channel];
  writeFeedOverrides(feedOverrides);
  renderChannel(session.config.channel, false);
  showSetupToast('Channel edits reset');
});

/* ---------------- Momentum (Borrowed-Device Link) ---------------- */

function buildMomentumUrl() {
  const payload = {
    channel: session.config.channel,
    shellMode: session.config.shellMode,
    googleColumns: session.config.googleColumns,
    targetItemId: session.config.targetItemId,
    triggerType: session.config.triggerType,
    swipeCount: session.config.swipeCount,
    directionGuard: session.config.directionGuard,
    scrollFeel: session.config.scrollFeel,
    timedDelayMs: session.config.timedDelayMs,
  };
  const url = new URL('./', window.location.href);
  url.searchParams.set('m', encodeMomentumPayload(payload));
  return url.toString();
}

$('generate-momentum-btn').addEventListener('click', () => {
  $('momentum-url-output').value = buildMomentumUrl();
  showSetupToast('Momentum link ready');
});

$('copy-momentum-btn').addEventListener('click', async () => {
  const text = $('momentum-url-output').value || buildMomentumUrl();
  $('momentum-url-output').value = text;
  try {
    await navigator.clipboard.writeText(text);
    showSetupToast('Copied Momentum URL');
  } catch {
    showSetupToast('Select and copy the URL above');
  }
});

$('share-momentum-btn').addEventListener('click', async () => {
  const url = $('momentum-url-output').value || buildMomentumUrl();
  $('momentum-url-output').value = url;
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Link', url });
    } catch {
      // Cancelled
    }
  } else {
    showSetupToast('Use Copy Link on desktop');
  }
});

/* ---------------- Remote / Watch Companion ---------------- */

function buildRemoteUrl() {
  const url = new URL('./', window.location.href);
  const room = session.config.remoteRoom?.trim();
  url.searchParams.set('remote', room || '1');
  return url.toString();
}

$('open-remote-btn').addEventListener('click', () => {
  window.open(buildRemoteUrl(), '_blank', 'noopener');
});

$('copy-remote-link-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(buildRemoteUrl());
    showSetupToast('Remote Companion URL copied');
  } catch {
    showSetupToast('Could not copy URL');
  }
});

function handleRemoteCommand(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'arm') {
    session.arm();
    syncSetupUI();
  } else if (msg.type === 'disarm') {
    session.disarm();
    syncSetupUI();
  } else if (msg.type === 'scroll-top') {
    scrollSmoothlyToTop();
  } else if (msg.type === 'commit') {
    if (session.status !== 'armed') session.arm();
    triggerCommit('remote', velocity);
  } else if (msg.type === 'set-target') {
    if (msg.channel && !CHANNELS.some(channel => channel.id === msg.channel)) return;
    if (msg.channel && msg.channel !== session.config.channel) {
      renderChannel(msg.channel, true);
    }
    if (msg.targetItemId && currentItems.some(item => item.id === msg.targetItemId)) {
      session.updateConfig({ targetItemId: msg.targetItemId });
      saveConfig();
      syncSetupUI();
    }
  }
}

function connectRelayRoom() {
  if (relayEventSource) {
    relayEventSource.close();
    relayEventSource = null;
  }
  const room = isRemoteMode ? urlParams.get('remote') : session.config.remoteRoom;
  if (!room || room === '1' || isRemoteMode) return;

  try {
    relayEventSource = new EventSource(`https://ntfy.sh/${encodeURIComponent(room)}/sse`);
    relayEventSource.addEventListener('message', event => {
      try {
        const envelope = JSON.parse(event.data);
        const payload = typeof envelope.message === 'string'
          ? JSON.parse(envelope.message)
          : envelope;
        handleRemoteCommand(payload);
      } catch {
        // Ignore malformed relay messages
      }
    });
  } catch {
    // Ignore if offline
  }
}

if (localChannel && !isRemoteMode) {
  localChannel.addEventListener('message', event => {
    handleRemoteCommand(event.data);
  });
}

function initRemoteCompanionMode() {
  appShell.hidden = true;
  remoteView.hidden = false;

  const room = urlParams.get('remote');
  const hasRelay = room && room !== '1';
  $('remote-room-label').textContent = hasRelay
    ? `Live Relay Room: ${room}`
    : 'Local BroadcastChannel (same browser / device)';

  const chSelect = $('remote-channel-select');
  const tgtSelect = $('remote-target-select');

  function populateTargets(channelId) {
    const items = getChannelItems(channelId, feedOverrides);
    tgtSelect.replaceChildren(...items.map(item => {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = `${item.id} — ${item.title}`;
      return opt;
    }));
  }

  chSelect.value = session.config.channel;
  populateTargets(chSelect.value);
  tgtSelect.value = session.config.targetItemId;

  async function sendRemote(payload) {
    if (localChannel) localChannel.postMessage(payload);
    if (hasRelay) {
      try {
        await fetch(`https://ntfy.sh/${encodeURIComponent(room)}`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      } catch {
        $('remote-badge').textContent = 'Offline';
        return;
      }
    }
    $('remote-badge').textContent = `Sent: ${payload.type}`;
  }

  $('remote-commit-btn').addEventListener('click', () => sendRemote({ type: 'commit' }));
  $('remote-arm-btn').addEventListener('click', () => sendRemote({ type: 'arm' }));
  $('remote-disarm-btn').addEventListener('click', () => sendRemote({ type: 'disarm' }));
  $('remote-top-btn').addEventListener('click', () => sendRemote({ type: 'scroll-top' }));

  chSelect.addEventListener('change', () => {
    populateTargets(chSelect.value);
    sendRemote({ type: 'set-target', channel: chSelect.value, targetItemId: tgtSelect.value });
  });
  tgtSelect.addEventListener('change', () => {
    sendRemote({ type: 'set-target', channel: chSelect.value, targetItemId: tgtSelect.value });
  });
}

/* ---------------- Dialog Fallback (Safari closedby="any") ---------------- */

if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of [detailDialog, setupDialog, tabsDialog]) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', e => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', e => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

/* ---------------- Simplified setup ---------------- */

function organizeSetup() {
  for (const selectId of ['setup-channel', 'remote-channel-select']) {
    [...$(selectId).options].filter(option => !CHANNELS.some(ch => ch.id === option.value)).forEach(option => option.remove());
  }
  const force = document.querySelector('.setup-panel[data-panel="force"]');
  const channelRow = $('setup-channel').closest('.field-row');
  const channelGrid = channelRow.parentElement;
  const shellRow = $('setup-shell-mode').closest('.field-row');
  const feelRow = $('setup-feel').closest('.field-row');
  const googleRow = $('setup-google-cols').closest('.field-row');
  const feelGrid = feelRow.parentElement;
  const toggles = force.querySelector('.toggle-grid');
  const telemetry = document.querySelector('.setup-telemetry');
  const routines = force.querySelector('.routines-box');
  const themeRow = $('setup-theme').closest('.field-row');
  themeRow.hidden = true;
  channelRow.querySelector('label').textContent = 'Feed';
  force.querySelector('label[for="setup-target-search"]').textContent = 'Target';
  $('setup-target-search').placeholder = 'Find a target…';
  $('test-commit-btn').textContent = 'Test force';
  document.querySelector('.setup-eyebrow').hidden = true;
  channelGrid.before(channelRow);

  const advanced = document.createElement('details');
  advanced.className = 'routines-box';
  const advancedTitle = document.createElement('summary');
  advancedTitle.textContent = 'Advanced settings';
  shellRow.hidden = true;
  advanced.append(advancedTitle, shellRow, feelRow, googleRow, toggles, $('test-commit-btn'), telemetry);
  channelGrid.remove();
  feelGrid.remove();
  force.append(advanced);

  const presets = document.createElement('details');
  presets.className = 'routines-box';
  const presetsTitle = document.createElement('summary');
  presetsTitle.textContent = 'Saved routines';
  presets.append(presetsTitle, ...routines.children);
  presets.querySelector('h2')?.remove();
  routines.replaceWith(presets);

  const collections=document.createElement('details');collections.className='routines-box';collections.innerHTML='<summary>Shopping collections</summary><p class="hint-text">Import 1–50 products you may store. Embedded images work offline.</p><label for="collection-file">Import JSON</label><input id="collection-file" type="file" accept=".json,application/json"><label for="collection-select">Saved collection</label><select id="collection-select"></select><label for="collection-json">Or paste JSON</label><textarea id="collection-json" rows="3" placeholder="Collection JSON"></textarea><button type="button" id="collection-paste" class="secondary-btn">Save collection</button>';force.append(collections);
  const updatePicker=()=>{$('collection-select').replaceChildren(new Option('Choose collection',''),...[...shoppingPacks.values()].map(p=>new Option(p.query+' ('+p.items.length+')',p.key)));};updatePicker();
  $('collection-file').addEventListener('change',async e=>{const f=e.target.files[0];if(!f)return;try{if(f.size>40*1024*1024)throw Error('Choose a file under 40 MB.');const p=await importPack(JSON.parse(await f.text()));usePack(p);updatePicker();showSetupToast('Collection saved on this device');}catch(error){showSetupToast(error?.message||'Import failed');}finally{e.target.value='';}});
  $('collection-paste').addEventListener('click',async()=>{const field=$('collection-json');try{if(field.value.length>40*1024*1024)throw Error('Choose a smaller collection.');const p=await importPack(JSON.parse(field.value));usePack(p);updatePicker();field.value='';showSetupToast('Collection saved on this device');}catch(error){showSetupToast(error?.message||'Import failed');}});
  $('collection-select').addEventListener('change',e=>{const p=shoppingPacks.get(e.target.value);if(p)usePack(p);});
  const hint = document.querySelector('.setup-panel[data-panel="triggers"] .hint-box');
  hint.textContent = 'Hold the address bar or bookmarks icon to open setup. To quick-arm, tap the left side of the address bar three times. Keyboard: Alt+M for setup, Alt+A to arm.';
}

/* ---------------- Bootstrap ---------------- */

await loadPacks();
restorePack();
organizeSetup();
applyTheme();

if (isRemoteMode) {
  initRemoteCompanionMode();
} else {
  renderChannel(session.config.channel, true);
  if (layoutObserver) {
    layoutObserver.observe(feedViewport);
    layoutObserver.observe(feedTrack);
  }
  window.addEventListener('resize', recalculateLayout);
  window.addEventListener('orientationchange', recalculateLayout);
  window.visualViewport?.addEventListener('resize', recalculateLayout);
  connectRelayRoom();

  if (momentumToken && session.config.targetItemId === decodeMomentumPayload(momentumToken)?.targetItemId) {
    session.arm();
    syncSetupUI();
  }
}

if ('serviceWorker' in navigator) {
  const register=()=>navigator.serviceWorker.register('./sw.js').catch(()=>{});
  if(document.readyState==='complete')register();else window.addEventListener('load',register,{once:true});
}+item.price.toFixed(2):'',typeof item.rating==='number'?'★ '+item.rating:'',typeof item.reviews==='number'?'('+item.reviews.toLocaleString()+')':''].filter(Boolean).join(' · ') : (item.meta || '');
  $('detail-caption').textContent = item.caption || '';

  const imgSrc = item.customImage || item.image;
  $('detail-media').innerHTML = imgSrc
    ? `<img src="${escapeAttr(imgSrc)}" alt="${escapeAttr(item.title)}">`
    : '';

  $('detail-save-btn').textContent = ch === 'amazon' ? 'Save item' : 'Save';
  detailDialog.showModal();
}

$('detail-save-btn').addEventListener('click', () => {
  const ch = session.config.channel;
  $('detail-save-btn').textContent = 'Saved ✓';
  showGlobalToast('Saved');
});

/* ---------------- Discreet Setup Entry & Chrome ---------------- */

function attachLongPress(el, onTrigger) {
  if (!el) return;
  let timer = 0;
  let tapCount = 0;
  let tapResetTimer = 0;

  el.addEventListener('pointerdown', event => {
    if (event.button && event.button !== 0) return;

    if (momentumLocked) {
      tapCount += 1;
      clearTimeout(tapResetTimer);
      tapResetTimer = setTimeout(() => { tapCount = 0; }, 1400);
      if (tapCount >= 4) {
        tapCount = 0;
        momentumLocked = false;
        onTrigger();
      }
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(() => {
      onTrigger();
    }, 800);
  });

  const cancel = () => clearTimeout(timer);
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('pointerleave', cancel);
}

attachLongPress(urlPill, () => openSetupDialog());
attachLongPress($('nav-bookmarks'), () => openSetupDialog());


// Safari Tabs Switcher
$('nav-tabs').addEventListener('click', () => {
  const grid = $('safari-tabs-grid');
  grid.replaceChildren(...CHANNELS.map(ch => {
    const items = getChannelItems(ch.id, feedOverrides);
    const previewImg = items[0]?.image || './assets/wiki-2.jpg';
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `safari-tab-card${ch.id === session.config.channel ? ' is-current' : ''}`;
    card.innerHTML = `
      <img src="${escapeAttr(previewImg)}" alt="" aria-hidden="true">
      <div class="safari-tab-meta">
        <strong>${escapeHtml(ch.label)}</strong>
        <span>${escapeHtml(ch.domain)}</span>
      </div>
    `;
    card.addEventListener('click', () => {
      tabsDialog.close();
      renderChannel(ch.id, true);
    });
    return card;
  }));
  tabsDialog.showModal();
});

$('nav-bookmarks').addEventListener('click', () => showGlobalToast('Bookmarks'));
$('nav-share').addEventListener('click', async () => {
  const channel = CHANNELS.find(c => c.id === session.config.channel) ?? CHANNELS[0];
  if (navigator.share) {
    try {
      await navigator.share({ title: channel.label, url: window.location.href });
    } catch {
      // Cancelled
    }
  } else {
    showGlobalToast(channel.domain);
  }
});

$('nav-back').addEventListener('click', () => cycleChannel(-1));
$('nav-forward').addEventListener('click', () => cycleChannel(1));

function cycleChannel(step) {
  const idx = CHANNELS.findIndex(c => c.id === session.config.channel);
  const next = CHANNELS[(idx + step + CHANNELS.length) % CHANNELS.length];
  renderChannel(next.id, true);
}

function scrollSmoothlyToTop() {
  stopAnimationLoop();
  activeTrajectory = computeForceTrajectory({
    startY: scrollY,
    targetY: 0,
    velocity: 0,
    scrollFeel: 'snappy',
  });
  trajectoryStartTime = performance.now();
  mode = 'trajectory';
  ensureAnimationLoop();
}

refreshBtn.addEventListener('click', event => {
  event.stopPropagation();
  if (session.status === 'armed' && session.config.triggerType === 'scroll-top') {
    triggerCommit('scroll-top', 0.35);
    return;
  }
  scrollSmoothlyToTop();
});

backToTopBtn.addEventListener('click', scrollSmoothlyToTop);

cornerTriggerZone.addEventListener('click', () => {
  if (session.status === 'armed' && session.config.triggerType === 'corner-tap') {
    triggerCommit('corner-tap', velocity);
  }
});

window.addEventListener('keydown', event => {
  if (event.altKey && (event.key === 'm' || event.key === 'M' || event.code === 'KeyM')) {
    event.preventDefault();
    if (setupDialog.open) {
      setupDialog.close();
    } else {
      openSetupDialog();
    }
    return;
  }

  if (setupDialog.open || detailDialog.open || tabsDialog.open) return;
  if (event.altKey && event.code === 'KeyA' && !event.repeat && !momentumLocked) { event.preventDefault(); armPreparedRoutine(); return; }

  if (event.key === 'Escape' && session.status === 'armed') {
    session.disarm();
    syncSetupUI();
    return;
  }

  if ((event.key === ' ' || event.key === 'Enter') && session.status === 'armed') {
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
    event.preventDefault();
    triggerCommit('keyboard', velocity);
  }
});

function handleDeviceOrientation(event) {
  if (session.status !== 'armed' || session.config.triggerType !== 'motion-flip') return;
  const beta = typeof event.beta === 'number' ? Math.abs(event.beta) : 0;
  if (beta > 115) {
    motionSeenFaceDown = true;
  } else if (motionSeenFaceDown && beta < 75) {
    motionSeenFaceDown = false;
    triggerCommit('motion-flip', velocity);
  }
}

function attachMotionListener() {
  if (motionListenerAttached) return;
  window.addEventListener('deviceorientation', handleDeviceOrientation);
  motionListenerAttached = true;
}

$('enable-motion-btn').addEventListener('click', async () => {
  const statusEl = $('motion-status-text');
  try {
    if (typeof DeviceOrientationEvent !== 'undefined'
      && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const result = await DeviceOrientationEvent.requestPermission();
      if (result !== 'granted') {
        statusEl.textContent = 'Permission declined by browser.';
        return;
      }
    }
    attachMotionListener();
    statusEl.textContent = 'Motion flip sensor active.';
  } catch {
    statusEl.textContent = 'Motion sensor unavailable on this device.';
  }
});

/* ---------------- Performer Setup Console ---------------- */

function openSetupDialog(initialTab = 'force') {
  switchSetupTab(initialTab);
  syncSetupUI();
  setupDialog.showModal();
}

function switchSetupTab(panelName) {
  document.querySelectorAll('.setup-tab').forEach(tab => {
    const active = tab.dataset.panel === panelName;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.setup-panel').forEach(panel => {
    panel.hidden = panel.dataset.panel !== panelName;
  });
}

document.querySelectorAll('.setup-tab').forEach(tab => {
  tab.addEventListener('click', () => switchSetupTab(tab.dataset.panel));
});

function syncSetupUI() {
  const { config, status, swipesUsed, lastCommitSource } = session;
  $('setup-status-pill').textContent = status.toUpperCase();
  $('setup-status-pill').dataset.state = status;

  peekDot.hidden = !config.peekDot;
  peekDot.dataset.armed = String(status === 'armed');

  $('setup-channel').value = config.channel;
  $('setup-google-cols').closest('.field-row').hidden = config.channel !== 'google';
  $('disarm-btn').hidden = status === 'idle';
  $('setup-shell-mode').value = config.shellMode || 'auto';
  $('setup-google-cols').value = String(config.googleColumns || 2);
  $('setup-feel').value = config.scrollFeel;
  $('setup-theme').value = config.theme;
  $('setup-peek-dot').checked = Boolean(config.peekDot);
  $('setup-haptics').checked = Boolean(config.haptics);
  $('setup-trigger-type').value = config.triggerType;
  $('setup-swipe-count').value = String(config.swipeCount);
  $('swipe-count-readout').textContent = String(config.swipeCount);
  $('setup-direction-guard').checked = Boolean(config.directionGuard);
  $('setup-timed-delay').value = String(Math.round((config.timedDelayMs || 4000) / 1000));
  $('setup-remote-room').value = config.remoteRoom || '';

  $('swipe-count-options').hidden = config.triggerType !== 'swipe-count';
  $('timed-options').hidden = config.triggerType !== 'timed';
  $('motion-options').hidden = config.triggerType !== 'motion-flip';
  $('remote-options').hidden = config.triggerType !== 'remote';

  $('tel-swipes').textContent = String(swipesUsed);
  $('tel-source').textContent = lastCommitSource || '—';

  renderTargetPicker();
  syncItemEditorForm();
  renderSavedRoutines();
  updateTelemetry();
}

function updateTelemetry() {
  const telScroll = $('tel-scroll');
  const telTarget = $('tel-target');
  if (!telScroll || !telTarget) return;
  telScroll.textContent = `${Math.round(scrollY)} px`;
  const range = resolveTargetOffsetById(session.config.targetItemId);
  telTarget.textContent = range ? `${Math.round(range.idealY)} px` : '—';
}

function renderTargetPicker() {
  const query = $('setup-target-search').value.trim().toLowerCase();
  const list = $('target-picker-list');
  const items = (liveSearchItems ?? getChannelItems(session.config.channel, feedOverrides)).filter(item => (
    !query || item.title.toLowerCase().includes(query) || item.id.toLowerCase().includes(query)
  ));

  const frag = document.createDocumentFragment();
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `target-option${item.id === session.config.targetItemId ? ' is-selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(item.id === session.config.targetItemId));
    const thumb = item.customImage || item.image || './assets/wiki-2.jpg';
    btn.innerHTML = `
      <img class="target-thumb" src="${escapeAttr(thumb)}" alt="" aria-hidden="true">
      <span class="target-option-text">
        <span class="target-option-title">${escapeHtml(item.title)}</span>
        <span class="target-option-id">${escapeHtml(item.subtitle || '')}</span>
      </span>
    `;
    btn.addEventListener('click', () => {
      session.updateConfig({ targetItemId: item.id });
      saveConfig();
      syncSetupUI();
    });
    frag.appendChild(btn);
  }
  list.replaceChildren(frag);
}

$('setup-target-search').addEventListener('input', renderTargetPicker);
$('setup-channel').addEventListener('change', event => renderChannel(event.target.value, true));
$('setup-shell-mode').addEventListener('change', event => {
  session.updateConfig({ shellMode: event.target.value });
  saveConfig();
  renderChannel(session.config.channel, false);
});
$('setup-google-cols').addEventListener('change', event => {
  session.updateConfig({ googleColumns: Number(event.target.value) });
  saveConfig();
  renderChannel(session.config.channel, false);
});
$('setup-feel').addEventListener('change', event => {
  session.updateConfig({ scrollFeel: event.target.value });
  saveConfig();
});
$('setup-theme').addEventListener('change', event => {
  session.updateConfig({ theme: event.target.value });
  saveConfig();
  applyTheme();
});
$('setup-peek-dot').addEventListener('change', event => {
  session.updateConfig({ peekDot: event.target.checked });
  saveConfig();
  syncSetupUI();
});
$('setup-haptics').addEventListener('change', event => {
  session.updateConfig({ haptics: event.target.checked });
  saveConfig();
});
$('setup-trigger-type').addEventListener('change', event => {
  session.updateConfig({ triggerType: event.target.value });
  saveConfig();
  if (event.target.value === 'motion-flip') attachMotionListener();
  syncSetupUI();
});
$('setup-swipe-count').addEventListener('input', event => {
  const count = Number(event.target.value);
  session.updateConfig({ swipeCount: count });
  $('swipe-count-readout').textContent = String(count);
  saveConfig();
});
$('setup-direction-guard').addEventListener('change', event => {
  session.updateConfig({ directionGuard: event.target.checked });
  saveConfig();
});
$('setup-timed-delay').addEventListener('change', event => {
  const sec = clamp(Number(event.target.value) || 4, 1, 30);
  session.updateConfig({ timedDelayMs: sec * 1000 });
  saveConfig();
});
$('setup-remote-room').addEventListener('change', event => {
  session.updateConfig({ remoteRoom: event.target.value.trim() });
  saveConfig();
  connectRelayRoom();
});

function armPreparedRoutine() {
  if (!packLoadComplete || session.status === 'armed' || !currentItems.some(item => item.id === session.config.targetItemId)) return false;
  motionSeenFaceDown = false;
  if (session.config.triggerType === 'motion-flip') attachMotionListener();
  session.arm();
  syncSetupUI();
  return true;
}
$('arm-routine-btn').addEventListener('click', () => {
  if (armPreparedRoutine() || session.status === 'armed') setupDialog.close();
});
// Three short taps confined to the left address control. Long press still opens setup.
let armTapTimes = [];
let armDown = null;
urlPill.addEventListener('pointerdown', event => {
  if (event.target.closest('.safari-aa') && event.isPrimary && event.button === 0) {
    armDown = { t: performance.now(), x: event.clientX, y: event.clientY };
  } else { armDown = null; armTapTimes = []; }
});
urlPill.addEventListener('pointercancel', () => { armDown = null; armTapTimes = []; });
urlPill.addEventListener('pointerup', event => {
  const down = armDown; armDown = null;
  if (!down || momentumLocked || setupDialog.open || detailDialog.open || tabsDialog.open || !event.target.closest('.safari-aa')) return;
  const now = performance.now();
  if (now - down.t > 300 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 10) { armTapTimes = []; return; }
  armTapTimes = armTapTimes.filter(t => now - t <= 1000);
  armTapTimes.push(now);
  if (armTapTimes.length === 3) {
    armTapTimes = [];
    if (armPreparedRoutine() && session.config.haptics) navigator.vibrate?.(15);
  }
});

$('test-commit-btn').addEventListener('click', () => {
  if (session.status !== 'armed') session.arm();
  setupDialog.close();
  requestAnimationFrame(() => {
    triggerCommit('manual-test', 0.9);
  });
});

$('disarm-btn').addEventListener('click', () => {
  session.disarm();
  syncSetupUI();
  showSetupToast('Routine disarmed');
});

/* ---------------- Saved Routines ---------------- */

function renderSavedRoutines() {
  const container = $('saved-routines-list');
  const activeRoutines = savedRoutines.filter(routine => CHANNELS.some(channel => channel.id === routine.config.channel));
  if (!activeRoutines.length) {
    container.innerHTML = '<p class="hint-text">No saved routines yet.</p>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const routine of activeRoutines) {
    const row = document.createElement('div');
    row.className = 'routine-chip';
    row.innerHTML = `
      <div class="routine-chip-info">
        <span class="routine-chip-name">${escapeHtml(routine.name)}</span>
        <span class="routine-chip-meta">${escapeHtml(routine.config.channel)} · ${escapeHtml(routine.config.targetItemId)} · ${escapeHtml(routine.config.triggerType)}</span>
      </div>
      <div class="routine-chip-actions">
        <button type="button" data-action="load">Load</button>
        <button type="button" data-action="delete">✕</button>
      </div>
    `;
    row.querySelector('[data-action="load"]').addEventListener('click', () => {
      liveSearchItems = null; liveSearchQuery=''; searchSource='';
      if(String(routine.config.targetItemId).startsWith('pack-')&&![...shoppingPacks.values()].some(p=>p.items.some(i=>i.id===routine.config.targetItemId))){showSetupToast('Import the routine collection first');return;}
      session.updateConfig(routine.config);
      saveConfig();
      renderChannel(session.config.channel, true);
      showSetupToast(`Loaded "${routine.name}"`);
    });
    row.querySelector('[data-action="delete"]').addEventListener('click', () => {
      savedRoutines = savedRoutines.filter(r => r.id !== routine.id);
      writeSavedRoutines();
      renderSavedRoutines();
    });
    frag.appendChild(row);
  }
  container.replaceChildren(frag);
}

$('save-routine-btn').addEventListener('click', () => {
  const input = $('routine-name-input');
  const name = input.value.trim();
  if (!name) {
    showSetupToast('Enter a routine name first');
    return;
  }
  savedRoutines.unshift({
    id: `rtn-${Date.now()}`,
    name,
    config: { ...session.config },
  });
  savedRoutines = savedRoutines.slice(0, 20);
  writeSavedRoutines();
  input.value = '';
  renderSavedRoutines();
  showSetupToast(`Saved "${name}"`);
});

/* ---------------- Edit Mode ---------------- */

function syncItemEditorForm() {
  const item = currentItems.find(entry => entry.id === session.config.targetItemId);
  if (!item) return;
  $('editor-item-id').textContent = item.id;
  $('edit-title').value = item.title || '';
  $('edit-subtitle').value = item.subtitle || '';
  $('edit-meta').value = item.price != null ? String(item.price) : (item.meta || '');
  $('edit-caption').value = item.caption || '';
}

function downscaleImageToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const maxDim = 900;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

$('item-editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const channelId = session.config.channel;
  const itemId = session.config.targetItemId;

  const metaVal = $('edit-meta').value.trim();
  const patch = {
    title: $('edit-title').value.trim(),
    subtitle: $('edit-subtitle').value.trim(),
    caption: $('edit-caption').value.trim(),
  };
  if (channelId === 'amazon' && metaVal && !Number.isNaN(Number(metaVal))) {
    patch.price = Number(metaVal);
  } else {
    patch.meta = metaVal;
  }

  const fileInput = $('edit-image-file');
  if (fileInput.files && fileInput.files[0]) {
    try {
      patch.customImage = await downscaleImageToDataUrl(fileInput.files[0]);
      fileInput.value = '';
    } catch {
      showSetupToast('Could not read image file');
    }
  }

  feedOverrides[channelId] = feedOverrides[channelId] ?? { edited: {}, custom: [] };
  if (itemId.startsWith('custom-')) {
    const customList = feedOverrides[channelId].custom;
    const idx = customList.findIndex(entry => entry.id === itemId);
    if (idx >= 0) customList[idx] = { ...customList[idx], ...patch };
  } else {
    feedOverrides[channelId].edited[itemId] = {
      ...(feedOverrides[channelId].edited[itemId] ?? {}),
      ...patch,
    };
  }

  writeFeedOverrides(feedOverrides);
  renderChannel(channelId, false);
  showSetupToast(`Updated ${itemId}`);
});

$('clear-custom-image-btn').addEventListener('click', () => {
  const channelId = session.config.channel;
  const itemId = session.config.targetItemId;
  if (feedOverrides[channelId]?.edited?.[itemId]) {
    delete feedOverrides[channelId].edited[itemId].customImage;
    writeFeedOverrides(feedOverrides);
    renderChannel(channelId, false);
    showSetupToast('Custom photo cleared');
  }
});

$('add-custom-item-btn').addEventListener('click', () => {
  const title = $('add-item-title').value.trim();
  if (!title) {
    showSetupToast('Enter a title for the new item');
    return;
  }
  const subtitle = $('add-item-subtitle').value.trim();
  const channelId = session.config.channel;
  const fallbackImg = currentItems[0]?.image || './assets/wiki-2.jpg';
  const newItem = {
    id: `custom-${Date.now().toString(36)}`,
    title,
    subtitle: subtitle || 'Featured',
    meta: '4,102 likes',
    price: 49.99,
    rating: 4.8,
    reviews: 412,
    tag: '',
    caption: '',
    image: fallbackImg,
  };

  feedOverrides[channelId] = feedOverrides[channelId] ?? { edited: {}, custom: [] };
  feedOverrides[channelId].custom.push(newItem);
  writeFeedOverrides(feedOverrides);

  $('add-item-title').value = '';
  $('add-item-subtitle').value = '';
  session.updateConfig({ targetItemId: newItem.id });
  saveConfig();
  renderChannel(channelId, false);
  showSetupToast(`Added & targeted ${newItem.id}`);
});

$('toggle-inline-edit-btn').addEventListener('click', () => {
  inlineEditMode = !inlineEditMode;
  $('toggle-inline-edit-btn').textContent = inlineEditMode
    ? 'Disable Tap-to-Edit'
    : 'Enable Tap-to-Edit';
  renderChannel(session.config.channel, false);
  if (inlineEditMode) setupDialog.close();
});

exitEditBtn.addEventListener('click', () => {
  inlineEditMode = false;
  $('toggle-inline-edit-btn').textContent = 'Enable Tap-to-Edit';
  renderChannel(session.config.channel, false);
});

$('reset-feed-edits-btn').addEventListener('click', () => {
  delete feedOverrides[session.config.channel];
  writeFeedOverrides(feedOverrides);
  renderChannel(session.config.channel, false);
  showSetupToast('Channel edits reset');
});

/* ---------------- Momentum (Borrowed-Device Link) ---------------- */

function buildMomentumUrl() {
  const payload = {
    channel: session.config.channel,
    shellMode: session.config.shellMode,
    googleColumns: session.config.googleColumns,
    targetItemId: session.config.targetItemId,
    triggerType: session.config.triggerType,
    swipeCount: session.config.swipeCount,
    directionGuard: session.config.directionGuard,
    scrollFeel: session.config.scrollFeel,
    timedDelayMs: session.config.timedDelayMs,
  };
  const url = new URL('./', window.location.href);
  url.searchParams.set('m', encodeMomentumPayload(payload));
  return url.toString();
}

$('generate-momentum-btn').addEventListener('click', () => {
  $('momentum-url-output').value = buildMomentumUrl();
  showSetupToast('Momentum link ready');
});

$('copy-momentum-btn').addEventListener('click', async () => {
  const text = $('momentum-url-output').value || buildMomentumUrl();
  $('momentum-url-output').value = text;
  try {
    await navigator.clipboard.writeText(text);
    showSetupToast('Copied Momentum URL');
  } catch {
    showSetupToast('Select and copy the URL above');
  }
});

$('share-momentum-btn').addEventListener('click', async () => {
  const url = $('momentum-url-output').value || buildMomentumUrl();
  $('momentum-url-output').value = url;
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Link', url });
    } catch {
      // Cancelled
    }
  } else {
    showSetupToast('Use Copy Link on desktop');
  }
});

/* ---------------- Remote / Watch Companion ---------------- */

function buildRemoteUrl() {
  const url = new URL('./', window.location.href);
  const room = session.config.remoteRoom?.trim();
  url.searchParams.set('remote', room || '1');
  return url.toString();
}

$('open-remote-btn').addEventListener('click', () => {
  window.open(buildRemoteUrl(), '_blank', 'noopener');
});

$('copy-remote-link-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(buildRemoteUrl());
    showSetupToast('Remote Companion URL copied');
  } catch {
    showSetupToast('Could not copy URL');
  }
});

function handleRemoteCommand(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'arm') {
    session.arm();
    syncSetupUI();
  } else if (msg.type === 'disarm') {
    session.disarm();
    syncSetupUI();
  } else if (msg.type === 'scroll-top') {
    scrollSmoothlyToTop();
  } else if (msg.type === 'commit') {
    if (session.status !== 'armed') session.arm();
    triggerCommit('remote', velocity);
  } else if (msg.type === 'set-target') {
    if (msg.channel && !CHANNELS.some(channel => channel.id === msg.channel)) return;
    if (msg.channel && msg.channel !== session.config.channel) {
      renderChannel(msg.channel, true);
    }
    if (msg.targetItemId && currentItems.some(item => item.id === msg.targetItemId)) {
      session.updateConfig({ targetItemId: msg.targetItemId });
      saveConfig();
      syncSetupUI();
    }
  }
}

function connectRelayRoom() {
  if (relayEventSource) {
    relayEventSource.close();
    relayEventSource = null;
  }
  const room = isRemoteMode ? urlParams.get('remote') : session.config.remoteRoom;
  if (!room || room === '1' || isRemoteMode) return;

  try {
    relayEventSource = new EventSource(`https://ntfy.sh/${encodeURIComponent(room)}/sse`);
    relayEventSource.addEventListener('message', event => {
      try {
        const envelope = JSON.parse(event.data);
        const payload = typeof envelope.message === 'string'
          ? JSON.parse(envelope.message)
          : envelope;
        handleRemoteCommand(payload);
      } catch {
        // Ignore malformed relay messages
      }
    });
  } catch {
    // Ignore if offline
  }
}

if (localChannel && !isRemoteMode) {
  localChannel.addEventListener('message', event => {
    handleRemoteCommand(event.data);
  });
}

function initRemoteCompanionMode() {
  appShell.hidden = true;
  remoteView.hidden = false;

  const room = urlParams.get('remote');
  const hasRelay = room && room !== '1';
  $('remote-room-label').textContent = hasRelay
    ? `Live Relay Room: ${room}`
    : 'Local BroadcastChannel (same browser / device)';

  const chSelect = $('remote-channel-select');
  const tgtSelect = $('remote-target-select');

  function populateTargets(channelId) {
    const items = getChannelItems(channelId, feedOverrides);
    tgtSelect.replaceChildren(...items.map(item => {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = `${item.id} — ${item.title}`;
      return opt;
    }));
  }

  chSelect.value = session.config.channel;
  populateTargets(chSelect.value);
  tgtSelect.value = session.config.targetItemId;

  async function sendRemote(payload) {
    if (localChannel) localChannel.postMessage(payload);
    if (hasRelay) {
      try {
        await fetch(`https://ntfy.sh/${encodeURIComponent(room)}`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      } catch {
        $('remote-badge').textContent = 'Offline';
        return;
      }
    }
    $('remote-badge').textContent = `Sent: ${payload.type}`;
  }

  $('remote-commit-btn').addEventListener('click', () => sendRemote({ type: 'commit' }));
  $('remote-arm-btn').addEventListener('click', () => sendRemote({ type: 'arm' }));
  $('remote-disarm-btn').addEventListener('click', () => sendRemote({ type: 'disarm' }));
  $('remote-top-btn').addEventListener('click', () => sendRemote({ type: 'scroll-top' }));

  chSelect.addEventListener('change', () => {
    populateTargets(chSelect.value);
    sendRemote({ type: 'set-target', channel: chSelect.value, targetItemId: tgtSelect.value });
  });
  tgtSelect.addEventListener('change', () => {
    sendRemote({ type: 'set-target', channel: chSelect.value, targetItemId: tgtSelect.value });
  });
}

/* ---------------- Dialog Fallback (Safari closedby="any") ---------------- */

if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of [detailDialog, setupDialog, tabsDialog]) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', e => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', e => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

/* ---------------- Simplified setup ---------------- */

function organizeSetup() {
  for (const selectId of ['setup-channel', 'remote-channel-select']) {
    [...$(selectId).options].filter(option => !CHANNELS.some(ch => ch.id === option.value)).forEach(option => option.remove());
  }
  const force = document.querySelector('.setup-panel[data-panel="force"]');
  const channelRow = $('setup-channel').closest('.field-row');
  const channelGrid = channelRow.parentElement;
  const shellRow = $('setup-shell-mode').closest('.field-row');
  const feelRow = $('setup-feel').closest('.field-row');
  const googleRow = $('setup-google-cols').closest('.field-row');
  const feelGrid = feelRow.parentElement;
  const toggles = force.querySelector('.toggle-grid');
  const telemetry = document.querySelector('.setup-telemetry');
  const routines = force.querySelector('.routines-box');
  const themeRow = $('setup-theme').closest('.field-row');
  themeRow.hidden = true;
  channelRow.querySelector('label').textContent = 'Feed';
  force.querySelector('label[for="setup-target-search"]').textContent = 'Target';
  $('setup-target-search').placeholder = 'Find a target…';
  $('test-commit-btn').textContent = 'Test force';
  document.querySelector('.setup-eyebrow').hidden = true;
  channelGrid.before(channelRow);

  const advanced = document.createElement('details');
  advanced.className = 'routines-box';
  const advancedTitle = document.createElement('summary');
  advancedTitle.textContent = 'Advanced settings';
  shellRow.hidden = true;
  advanced.append(advancedTitle, shellRow, feelRow, googleRow, toggles, $('test-commit-btn'), telemetry);
  channelGrid.remove();
  feelGrid.remove();
  force.append(advanced);

  const presets = document.createElement('details');
  presets.className = 'routines-box';
  const presetsTitle = document.createElement('summary');
  presetsTitle.textContent = 'Saved routines';
  presets.append(presetsTitle, ...routines.children);
  presets.querySelector('h2')?.remove();
  routines.replaceWith(presets);

  const collections=document.createElement('details');collections.className='routines-box';collections.innerHTML='<summary>Shopping collections</summary><p class="hint-text">Import 1–50 products you may store. Embedded images work offline.</p><label for="collection-file">Import JSON</label><input id="collection-file" type="file" accept=".json,application/json"><label for="collection-select">Saved collection</label><select id="collection-select"></select>';force.append(collections);
  const updatePicker=()=>{$('collection-select').replaceChildren(new Option('Choose collection',''),...[...shoppingPacks.values()].map(p=>new Option(p.query+' ('+p.items.length+')',p.key)));};updatePicker();
  $('collection-file').addEventListener('change',async e=>{const f=e.target.files[0];if(!f)return;try{if(f.size>40*1024*1024)throw Error('Choose a file under 40 MB.');const p=await importPack(JSON.parse(await f.text()));usePack(p);updatePicker();showSetupToast('Collection saved on this device');}catch(error){showSetupToast(error?.message||'Import failed');}finally{e.target.value='';}});
  $('collection-select').addEventListener('change',e=>{const p=shoppingPacks.get(e.target.value);if(p)usePack(p);});
  const hint = document.querySelector('.setup-panel[data-panel="triggers"] .hint-box');
  hint.textContent = 'Hold the address bar or bookmarks icon to open setup. To quick-arm, tap the left side of the address bar three times. Keyboard: Alt+M for setup, Alt+A to arm.';
}

/* ---------------- Bootstrap ---------------- */

await loadPacks();
restorePack();
organizeSetup();
applyTheme();

if (isRemoteMode) {
  initRemoteCompanionMode();
} else {
  renderChannel(session.config.channel, true);
  if (layoutObserver) {
    layoutObserver.observe(feedViewport);
    layoutObserver.observe(feedTrack);
  }
  window.addEventListener('resize', recalculateLayout);
  window.addEventListener('orientationchange', recalculateLayout);
  window.visualViewport?.addEventListener('resize', recalculateLayout);
  connectRelayRoom();

  if (momentumToken && session.config.targetItemId === decodeMomentumPayload(momentumToken)?.targetItemId) {
    session.arm();
    syncSetupUI();
  }
}

if ('serviceWorker' in navigator) {
  const register=()=>navigator.serviceWorker.register('./sw.js').catch(()=>{});
  if(document.readyState==='complete')register();else window.addEventListener('load',register,{once:true});
}

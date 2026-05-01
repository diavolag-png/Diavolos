/* ════════════════════════════════════════════
   Service Worker — Offline support
   Cache στρατηγικές:
   • App shell (HTML/CSS/JS): cache-first
   • Map tiles: cache-first με network fallback
   • Όλα τα υπόλοιπα: network-first
══════════════════════════════════════════════ */

const APP_CACHE   = 'psaroxartis-app-v2';
const TILES_CACHE = 'psaroxartis-tiles-v2';

/* Keep-alive: register periodic sync if available, και αποθήκευσε pending download */
let activeDownload = null;

/* App shell — βασικά αρχεία της εφαρμογής */
const APP_FILES = [
    './',
    './index.html',
    './manifest.json',
    './icon.png',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
    'https://fonts.googleapis.com/css2?family=Tinos:wght@400;700&family=Source+Code+Pro:wght@400;600;700&display=swap'
];

self.addEventListener('install', e => {
    e.waitUntil(
        caches.open(APP_CACHE).then(cache => {
            /* Try to cache, but don't fail install if some fail */
            return Promise.allSettled(
                APP_FILES.map(url =>
                    cache.add(url).catch(err => console.warn('Skip cache:', url, err))
                )
            );
        }).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', e => {
    e.waitUntil(
        caches.keys().then(keys =>
            Promise.all(
                keys.filter(k => k !== APP_CACHE && k !== TILES_CACHE)
                    .map(k => caches.delete(k))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', e => {
    const url = e.request.url;

    /* Map tiles — cache-first (στατικά, δεν αλλάζουν) */
    const isTile = /\.(?:png|jpg|jpeg)\?|tile\.openstreetmap|basemaps\.cartocdn|server\.arcgisonline|tiles\.openseamap|elevation-tiles-prod/.test(url);

    if (isTile) {
        e.respondWith(
            caches.open(TILES_CACHE).then(cache =>
                cache.match(e.request).then(cached => {
                    if (cached) return cached;
                    return fetch(e.request).then(res => {
                        if (res && res.status === 200) {
                            cache.put(e.request, res.clone()).catch(()=>{});
                        }
                        return res;
                    }).catch(() => {
                        /* Offline & no cache → return placeholder */
                        return new Response('', { status: 504 });
                    });
                })
            )
        );
        return;
    }

    /* App files — cache-first */
    if (APP_FILES.some(f => url.endsWith(f) || url === f)) {
        e.respondWith(
            caches.match(e.request).then(cached =>
                cached || fetch(e.request)
            )
        );
        return;
    }

    /* Default — network-first με cache fallback */
    e.respondWith(
        fetch(e.request).then(res => {
            if (res && res.status === 200 && url.startsWith('http')) {
                const copy = res.clone();
                caches.open(APP_CACHE).then(c => c.put(e.request, copy)).catch(()=>{});
            }
            return res;
        }).catch(() => caches.match(e.request))
    );
});

/* ════════════════════════════════════════════
   Bulk download — μηνύματα από την εφαρμογή
══════════════════════════════════════════════ */
self.addEventListener('message', e => {
    const data = e.data || {};

    if (data.type === 'DOWNLOAD_TILES') {
        const { urls } = data;
        /* Wrap in waitUntil to keep SW alive longer */
        e.waitUntil(downloadTiles(urls, e.source));
    }
    else if (data.type === 'KEEP_ALIVE') {
        /* Just respond — keeps SW from sleeping */
        e.source.postMessage({ type: 'PONG' });
    }
    else if (data.type === 'CLEAR_TILES') {
        caches.delete(TILES_CACHE).then(() => {
            e.source.postMessage({ type: 'TILES_CLEARED' });
        });
    }
    else if (data.type === 'TILE_STATS') {
        caches.open(TILES_CACHE).then(c => c.keys()).then(keys => {
            e.source.postMessage({ type: 'TILE_STATS', count: keys.length });
        });
    }
});

async function downloadTiles(urls, client) {
    const cache = await caches.open(TILES_CACHE);
    const total = urls.length;
    let done = 0, failed = 0;

    /* Timeout helper — αν ένα tile δεν απαντήσει σε 8 sec, παράτα το */
    function fetchWithTimeout(url, ms = 8000) {
        return new Promise((resolve, reject) => {
            const controller = new AbortController();
            const timer = setTimeout(() => {
                controller.abort();
                reject(new Error('timeout'));
            }, ms);
            fetch(url, { signal: controller.signal, mode: 'cors' })
                .then(res => { clearTimeout(timer); resolve(res); })
                .catch(err => { clearTimeout(timer); reject(err); });
        });
    }

    /* Retry once on failure */
    async function tryFetch(url) {
        try {
            return await fetchWithTimeout(url, 8000);
        } catch (e1) {
            await new Promise(r => setTimeout(r, 600));
            try {
                return await fetchWithTimeout(url, 12000);
            } catch (e2) {
                return null;
            }
        }
    }

    /* Παράλληλο σε ομάδες των 4 (πιο σταθερό από 6) */
    const BATCH = 4;
    let lastProgressSent = 0;

    for (let i = 0; i < urls.length; i += BATCH) {
        const group = urls.slice(i, i + BATCH);
        await Promise.all(group.map(async url => {
            try {
                const existing = await cache.match(url);
                if (existing) { done++; return; }
                const res = await tryFetch(url);
                if (res && res.status === 200) {
                    await cache.put(url, res);
                    done++;
                } else {
                    failed++;
                }
            } catch (err) {
                failed++;
            }
        }));

        /* Send progress μόνο κάθε 8 tiles για να μην πλημμυρίσουμε */
        if (done + failed - lastProgressSent >= 8 || i + BATCH >= urls.length) {
            lastProgressSent = done + failed;
            try {
                /* Στείλε σε ΟΛΟΥΣ τους clients (όχι μόνο τον αρχικό) — αν έγινε refresh */
                const allClients = await self.clients.matchAll();
                allClients.forEach(c => c.postMessage({
                    type: 'DOWNLOAD_PROGRESS',
                    done, failed, total
                }));
            } catch(e) {}
        }

        /* Yield to browser — μια microtask για να μη φάει τα πάντα */
        await new Promise(r => setTimeout(r, 30));
    }

    /* Send completion to all clients */
    try {
        const allClients = await self.clients.matchAll();
        allClients.forEach(c => c.postMessage({
            type: 'DOWNLOAD_COMPLETE',
            done, failed, total
        }));
    } catch(e) {}
}

# Suxieban Ad Block userscript

File: `suxieban-adblock.user.js`

This is a site-scoped Tampermonkey / Violentmonkey userscript. Its metadata matches only:

`https://www.suxieban.com/*`

It hides the site's known Google AdSense slot (`.divAds`), AdSense markup, and ad-network iframes, including dynamically inserted nodes. It collapses an otherwise empty ad-only column only after checking that no usable controls, text, or non-ad media remain. It does not target the Fabric canvases or drawing toolbar.

## Install persistently

Import `suxieban-adblock.user.js` into a userscript manager such as Tampermonkey or Violentmonkey and enable it. The live test in AI Browser used an in-page injection of the same source; that proves the selectors and mutation handling on the current page, but does not install a persistent browser extension.

## Runtime diagnostics

The script exposes `window.__SUXIEBAN_ADBLOCK__.getStats()` on matched pages. `disconnect()` stops observing and removes its hiding styles/markers; removed ad-network nodes themselves require a page reload to return.

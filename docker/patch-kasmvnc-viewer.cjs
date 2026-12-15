'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONNECT_ANCHOR = 'o.rfb.addEventListener("connect",o.connectFinished)';
const CLIPBOARD_ANCHOR = 'o.rfb.addEventListener("clipboard",o.clipboardReceive)';
const PASTE_MARKER = 'AI_BROWSER_MAC_PASTE_BRIDGE_V1';
const DOWNLINK_MARKER = 'AI_BROWSER_STANDALONE_CLIPBOARD_DOWNLINK_V1';

function replaceExactlyOnce(source, anchor, replacement, label) {
  const first = source.indexOf(anchor);
  if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) {
    throw new Error(`${label}: expected exactly one upstream KasmVNC anchor`);
  }
  return source.slice(0, first) + replacement + source.slice(first + anchor.length);
}

function patchKasmVncViewer(webRoot) {
  const assetsDir = path.join(webRoot, 'assets');
  const files = fs.readdirSync(assetsDir)
    .filter((name) => /^ui-[^/]+\.js$/.test(name));
  if (files.length !== 1) {
    throw new Error(`Expected exactly one KasmVNC UI asset, found ${files.length}`);
  }

  const assetPath = path.join(assetsDir, files[0]);
  let source = fs.readFileSync(assetPath, 'utf8');
  const hasPaste = source.includes(PASTE_MARKER);
  const hasDownlink = source.includes(DOWNLINK_MARKER);
  if (hasPaste && hasDownlink) return false;
  if (hasPaste || hasDownlink) {
    throw new Error('KasmVNC UI asset is only partially patched; refusing to continue');
  }

  const pasteBridge = `(()=>{/* ${PASTE_MARKER} */const i=document.getElementById("noVNC_keyboardinput");i&&i.addEventListener("keydown",function(e){if((e.metaKey||e.ctrlKey)&&String(e.key).toLowerCase()==="v"&&o.rfb.clipboardUp&&o.rfb.clipboardSeamless&&navigator.clipboard&&navigator.clipboard.readText){e.preventDefault();e.stopImmediatePropagation();const p=()=>{o.rfb.sendKey(65507,"ControlLeft",true);o.rfb.sendKey(118,"KeyV",true);o.rfb.sendKey(118,"KeyV",false);o.rfb.sendKey(65507,"ControlLeft",false)};navigator.clipboard.readText().then(t=>{if(t)o.rfb.clipboardPasteFrom(t);setTimeout(p,40)}).catch(t=>{Ve("Local clipboard read failed: "+t);setTimeout(p,40)})}},true)})()`;
  source = replaceExactlyOnce(
    source,
    CONNECT_ANCHOR,
    `${CONNECT_ANCHOR},${pasteBridge}`,
    'KasmVNC paste bridge',
  );

  const downlinkBridge = `o.rfb.addEventListener("clipboard",function(e){/* ${DOWNLINK_MARKER} */if(!Qt()&&o.rfb.clipboardDown&&o.rfb.clipboardSeamless&&navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(e.detail.text).catch(e=>Ve("Remote clipboard write failed: "+e))})`;
  source = replaceExactlyOnce(
    source,
    CLIPBOARD_ANCHOR,
    `${CLIPBOARD_ANCHOR},${downlinkBridge}`,
    'KasmVNC clipboard downlink bridge',
  );

  fs.writeFileSync(assetPath, source);
  return true;
}

if (require.main === module) {
  const webRoot = process.argv[2];
  if (!webRoot) {
    console.error('Usage: node patch-kasmvnc-viewer.cjs <KasmVNC web root>');
    process.exit(2);
  }
  const changed = patchKasmVncViewer(webRoot);
  process.stdout.write(changed ? 'Patched KasmVNC Viewer clipboard bridge\\n' : 'KasmVNC Viewer clipboard bridge already patched\\n');
}

module.exports = { patchKasmVncViewer };

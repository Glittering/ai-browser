// MCP InitializeResult instructions: keep the always-injected contract short and actionable.
export const MCP_INSTRUCTIONS = [
  'BFace（双面，旧名 ai-browser）is a real, visible browser; the user can watch and take over.',
  'Use for website work: open a page, read, click, fill a form, log in, publish, upload/download, or access signed-in data.',
  'Prefer it to headless for JS-rendered/signed-in pages, and to desktop-automation / computer-use for page work.',
  'Loop: browse_navigate -> browse_get_tree {subset:"interactive"} -> browse_act {action,target,based_on}. based_on blocks stale actions; reread when stale. success:true means the action was dispatched, not done; verify with browse_diff.',
  'Upload: file_selected=true means only selected in the page input; upload_completion=unverified. Check the app queue and final server artifact.',
  'Use browse_fill {field,value} to type, blur and read back; it does not click Save. Never use el.value = ... or raw setContent via evaluate: direct DOM writes skip framework state / blur.',
  'Visual gestures: browse_screenshot + device_pixel_ratio for image coords; drag.from/to; drag.points for coordinate drag (no target needed); stroke for continuous Canvas path. Fabric: interactive upper-canvas. Graph Canvas: browse_capabilities {deep:true,frame_ref} reads child-frame node/link models. Verify.',
  'Never invent IDs/passwords. Ask users for SMS/email/QR/device approval/payment or if visible UI cannot be done reliably; otherwise try it first.',
  'If tools are unavailable in this client, use the same engine from a shell: `bface call ui.get_tree \'{"subset":"interactive"}\'`.',
].join('\n');

// main/mcp_tools.js — the curated MCP tool list.
// Exported separately so tests can assert on it without triggering the
// mcp_server's main() side effects (spawning Electron / opening stdio).
// Tool count and descriptions are kept minimal to reduce per-message token
// cost in MCP clients that inject the full tool list on every turn.
//
// annotations 遵循 MCP Tool annotation 约定（title / readOnlyHint /
// destructiveHint / openWorldHint），Smithery / Cursor / Claude 等目录与客户端
// 会读取并渲染成徽标。只放布尔结论、不放长句，把额外 token 压到最低。
export const MCP_TOOLS = [
  {
    name: 'browse_navigate',
    title: 'Navigate tab',
    description: 'Use when the user wants to open a page or reach a URL in your tab, before reading or acting. Returns at the milestone (default: DOM ready), not load, which SPAs never fire.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' },
        wait_until: { type: 'string', enum: ['commit', 'domcontentloaded', 'load'], description: 'commit=fastest, unpainted; domcontentloaded=default; load=may hang on SPAs.', }
      },
      required: ['url']
    }
  },
  {
    name: 'browse_get_tree',
    title: 'Read semantic tree',
    description: 'Use to read the page tree; set changes_since for journal updates/notices.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        focused_only: { type: 'boolean', description: 'Return only the focused element subtree.', default: false },
        ax: { type: 'boolean', description: 'Use the AX read layer (links carry url).', default: false },
        subset: { type: 'string', enum: ['interactive', 'full'], description: 'Prune layout-only branches (token saver).' },
        mode: { type: 'string', enum: ['diff', 'full'], description: 'Return only new/hidden interactive nodes since last read.' },
        changes_since: { type: 'integer', minimum: 0 },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      }
    }
  },
  {
    name: 'browse_act',
    title: 'Act on element',
    description: 'Use page elements; target is a tree id from browse_get_tree, never visible text. based_on rejects stale refs.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'setContent', 'clear', 'focus', 'hover', 'scroll_to', 'upload', 'get_value', 'drag', 'stroke', 'press', 'wheel', 'paste'], description: 'Verb; use its matching params group.' },
        target: { type: 'string', description: 'Tree ref, not visible text. Optional only for press/drag.from.' },
        based_on: { type: 'string', description: 'Observation id from tree; stale tokens fail before input.' },
        text: { type: 'string', description: 'type appends; setContent replaces; paste fallback.' },
        html: { type: 'string', description: 'paste: prefer HTML to preserve formatting.' },
        value: { type: 'string', description: 'Option value for a <select>.' },
        file: { type: 'string', description: 'upload absolute path; selected does not mean uploaded.' },
        timeout_ms: { type: 'integer', description: 'Deadline ms (default 15000, max 300000); timeout may follow partial input.' },
        click: {
          type: 'object',
          description: 'click only.',
          properties: {
            url: { type: 'string', description: 'Hit the link whose href matches this URL (for composite cards with several links).' },
            keep_tab: { type: 'boolean', description: 'Stay on this tab instead of following a newly opened one.' },
            opened_tab_wait_ms: { type: 'integer', description: 'Wait ms for a site-opened tab.' },
            at: {
              type: 'object',
              description: 'Viewport CSS point; must hit target Canvas; main frame only.',
              properties: { x: { type: 'number' }, y: { type: 'number' } }
            }
          }
        },
        read: {
          type: 'object',
          description: 'get_value only; read without focus or input events.',
          properties: {
            offset: { type: 'integer', description: 'Start offset in Unicode code points (default 0).' },
            limit: { type: 'integer', description: 'Max code points (default 20000, cap 1000000).' }
          }
        },
        press: {
          type: 'object',
          description: 'press only; keys go to current focus.',
          properties: {
            key: { type: 'string', description: 'Delete, Escape, ArrowRight, Enter, or a combo like "Meta+a".' },
            keys: { type: 'array', items: { type: 'string' }, description: 'Sequence to press in order.' }
          }
        },
        wheel: {
          type: 'object',
          description: 'wheel only; default point is viewport centre.',
          properties: {
            dx: { type: 'number', description: 'Horizontal delta (positive scrolls right).' },
            dy: { type: 'number', description: 'Vertical delta. Negative scrolls up / zooms out.' },
            hold: { type: 'array', items: { type: 'string' }, description: 'Modifiers held, e.g. ["Control"] to zoom a canvas.' }
          }
        },
        drag: {
          type: 'object',
          description: 'drag: from/to or dx/dy; stroke: points.',
          properties: {
            from: {
              type: 'object',
              description: 'CSS viewport point; screenshot pixels use DPR.',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                anchor: { type: 'string', enum: ['center', 'left', 'right', 'top', 'bottom'] }
              }
            },
            points: { type: 'array', minItems: 2, maxItems: 2048, items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } }, description: 'stroke only: viewport CSS [x,y] pairs.' },
            duration_ms: { type: 'integer', minimum: 0, maximum: 10000, description: 'drag: total pointer duration (60-5000ms, default 420); stroke: path.' },
            to: {
              type: 'object',
              description: 'CSS viewport end point.',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                anchor: { type: 'string', enum: ['center', 'left', 'right', 'top', 'bottom'] }
              }
            },
            dx: { type: 'number', description: 'Instead of to.x.' },
            dy: { type: 'number', description: 'Instead of to.y.' },
            target_to: { type: 'string', description: 'data-ai-id to drop onto.' },
            hold: { type: 'array', items: { type: 'string' }, description: 'Held modifiers, e.g. ["Shift"].' },
            button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Canvas apps pan on middle/right drag.' }
          }
        },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      },
      required: ['action']
    }
  },
  {
    name: 'browse_fill',
    title: 'Fill a field by name',
    description: 'Use to fill a form field by name — real keys, blur, readback. Prefer over DOM assignment; does not save.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        field: { type: 'string', description: 'Field label from browse_get_tree.' },
        value: { type: 'string', description: 'Replacement text.' }
      },
      required: ['field', 'value']
    }
  },
  {
    name: 'browse_evaluate',
    title: 'Run page JavaScript',
    description: 'Run a JS expression in the page context and return its value. Promises are awaited (async IIFEs return their resolved value, not {}).',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        js: { type: 'string', description: 'Page-context JS expression (not statements). Max 5000 chars. Promises are awaited.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' },
        frame_ref: { type: 'string', description: 'Run inside this cross-process frame (an axf-... id from the tree). Pass it explicitly when touching iframe content: building the selector by string concatenation defeats the automatic route and the top-frame run returns null.' }
      },
      required: ['js']
    }
  },
  {
    name: 'browse_scroll',
    title: 'Scroll page',
    description: 'Scroll the page or an element into view.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'], default: 'down' },
        amount: { type: 'integer', default: 500, description: 'Pixels (ignored if target set).' },
        target: { type: 'string', description: 'data-ai-id to scroll into view.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      }
    }
  },
  {
    name: 'browse_wait',
    title: 'Wait for condition',
    description: 'Poll until a condition holds or timeout.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        condition: { type: 'string', enum: ['button_enabled', 'modal_appeared', 'text_contains', 'url_contains'] },
        target: { type: 'string', description: 'Button label (button_enabled).' },
        text: { type: 'string', description: 'Text/URL fragment (text_contains / url_contains).' },
        timeout_ms: { type: 'integer', default: 10000 },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      },
      required: ['condition']
    }
  },
  {
    name: 'browse_auth_state',
    title: 'Check login / auth-wall state',
    description: 'Still logged in, or bounced to a wall? auth_wall.detected=true → re-authenticate, stop debugging.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      }
    }
  },
  {
    name: 'browse_screenshot',
    title: 'Screenshot the viewport',
    description: 'Viewport screenshot (base64). Prefer when visuals/overlays matter; returns device_pixel_ratio.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'integer', description: 'Tab id; omit → session default.' },
        format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Image format. Default png. jpeg at quality 85 is ~5x smaller — prefer it for long pages.' },
        quality: { type: 'number', description: '0-100, jpeg/webp only (ignored for png). Default 85 for jpeg.' },
        fullPage: { type: 'boolean', description: 'Capture the full scrollable page, not just the viewport. Cannot be combined with clip.' },
        clip: {
          type: 'object',
          description: 'CSS-pixel rectangle {x,y,width,height,scale?}; zoom into one element.',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            scale: { type: 'number', description: 'Device scale factor, 0-4. Default 1.' }
          }
        },
        source: {
          type: 'string',
          enum: ['auto', 'surface', 'cdp'],
          description: 'auto|surface|cdp; receipt echoes source.',
        }
      }
    }
  },
  {
    name: 'browse_tabs',
    title: 'Tabs',
    description: 'Tabs: list/new/close/switch/window. Grouped, capped; new stays background unless show. new+profile = separate cookie jar.',
    // 合并前是 4 个工具（list / new / close / set_active），每个只承载一个动词。
    // 合并后 destructiveHint 只能是 false —— 否则 op=list 也会被标成破坏性操作；
    // close 的破坏性写在 description 里。这是合并的唯一语义代价，接受。
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'new', 'close', 'switch', 'window'], description: 'list | new | close | switch | window; switch = default.' },
        tab: { type: 'integer', description: 'close/switch: tab id; omit → session default.' },
        url: { type: 'string', description: 'new: URL (default about:blank).' },
        show: { type: 'boolean', description: 'new/switch: bring to front.' },
        visible: { type: 'boolean', description: 'window: true=show.' },
        profile: { type: 'string', description: 'new: private cookie jar; same name = same jar; omit = public.' }
      },
      required: ['op']
    }
  },
  {
    name: 'browse_network',
    title: 'Inspect network',
    description: 'Captured HTTP: list/get/clear/configure; headers + POST bodies, sensitive redacted.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'get', 'clear', 'configure'], description: 'Operation.' },
        network_id: { type: 'string', description: 'get: id from list.' },
        filters: {
          type: 'object',
          description: 'list only.',
          properties: {
            method: { type: 'array', items: { type: 'string' }, description: 'HTTP methods.' },
            url_contains: { type: 'string', description: 'URL substring.' },
            status_min: { type: 'integer' },
            status_max: { type: 'integer' },
            resource_type: { type: 'array', items: { type: 'string' }, description: 'XHR / Fetch / Document / …' },
            state: { type: 'array', items: { type: 'string' }, description: 'pending / finished / failed.' },
            started_after: { type: 'string', description: 'ISO timestamp.' },
            started_before: { type: 'string', description: 'ISO timestamp.' },
            limit: { type: 'integer', description: 'Page size (default 50, max 200).' },
            before_seq: { type: 'integer', description: 'Cursor from pagination.next_before_seq.' }
          }
        },
        include: {
          type: 'object',
          description: 'get only — what to bring back.',
          properties: {
            request_headers: { type: 'boolean' },
            response_headers: { type: 'boolean' },
            request_body: { type: 'boolean' },
            response_body: { type: 'boolean' },
            sensitive_headers: { type: 'boolean', description: 'Requires AI_BROWSER_NETWORK_SENSITIVE=1.' },
            body_limit: { type: 'integer', description: 'Body page size (default 65536, max 262144).' }
          }
        },
        body_offset: {
          type: 'object',
          description: 'get only — paginate a large body.',
          properties: {
            request: { type: 'integer' },
            response: { type: 'integer' }
          }
        },
        configure: {
          type: 'object',
          description: 'configure only.',
          properties: {
            enabled: { type: 'boolean', description: 'Turn capture on/off.' },
            capture_bodies: { type: 'string', enum: ['none', 'api', 'all'] }
          }
        },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      },
      required: ['operation']
    }
  },
  {
    name: 'browse_canvas',
    title: 'Read canvas',
    description: 'Read <canvas> from captured draw calls, not pixels: list/read/configure/capture. 2D text comes from fillText, so no OCR; WebGL is opaque.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'read', 'configure', 'capture'], description: 'Operation.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' },
        canvas_id: { type: 'string', description: 'read/capture: id from list.' },
        view: { type: 'string', enum: ['summary', 'calls'], description: 'read: summary (default) or raw draw calls.' },
        since_seq: { type: 'integer', description: 'read: cursor from pagination.next_seq.' },
        limit: { type: 'integer', description: 'read: page size (default 200, max 1000).' },
        mode: { type: 'string', enum: ['off', 'semantic', 'trace'], description: 'configure: recording mode.' },
        clear: { type: 'boolean', description: 'configure: drop retained calls.' },
        reload: { type: 'boolean', description: 'configure: reload to record earlier draws.' }
      },
      required: ['operation']
    }
  },
  {
    name: 'browse_diff',
    title: 'Snapshot and diff',
    description: 'Capture a baseline and diff it to verify added/removed/changed paths. Success alone is not evidence.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['snapshot', 'diff'], description: 'Operation.' },
        js: { type: 'string', description: 'JSON-serializable expression to capture. Omit for a site-agnostic DOM summary (role/label/value/disabled/size per element).' },
        label: { type: 'string', description: 'snapshot: a note for your own bookkeeping.' },
        frame_ref: { type: 'string', description: 'Frame selector from observed tree (e.g. frame-1); omit for top frame.' },
        snapshot: { type: 'string', description: 'diff: the id returned by snapshot.' },
        rearm: { type: 'boolean', description: 'diff: make the current state the new baseline, so you can loop "assert no change" over many steps.' },
        forget: { type: 'boolean', description: 'diff: drop the stored baseline when done.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      },
      required: ['operation']
    }
  },
  {
    name: 'browse_capabilities',
    title: 'Probe capabilities',
    description: 'Probe DOM/canvas, frames, app models and JSON routes; deep=true reads models, frame_ref selects a child frame.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        include_network: { type: 'boolean', description: 'Include observed JSON-ish endpoints (default true).' },
        network_limit: { type: 'integer', description: 'How many captured requests to scan.' },
        deep: { type: 'boolean', description: 'Probe app models too.' },
        frame_ref: { type: 'string', description: 'AX frame ref; scan child document.' },
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      }
    }
  },
  {
    name: 'browse_repaint',
    title: 'Force repaint',
    description: "Force the compositor to redraw a tab's view when the window shows a stale page; returns repaint_count.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'integer', description: 'Tab id; omit → session default.' }
      }
    }
  },
  {
    name: 'browse_downloads',
    title: 'List downloads',
    description: 'List a tab\'s downloads with on-disk paths. Downloads are async: poll this after clicking export, not in the click response.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'integer', description: 'Tab id; omit → session default.' },
      },
    },
  },
  {
    name: 'browse_errors',
    title: 'Read error log',
    description: 'Read the main-process error log: uncaught exceptions, crashes, failed navigations, RPC errors. Returns the on-disk JSONL path.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max entries to return (default 50).' },
        kind: { type: 'string', description: 'Filter by kind: uncaught_exception / unhandled_rejection / render_process_gone / child_process_gone / nav_fail / ws_error.' },
      },
    },
  },
  {
    name: 'browse_quit',
    title: 'Quit browser',
    description: 'Gracefully shut down the AI Browser (releases resources).',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} }
  }
];
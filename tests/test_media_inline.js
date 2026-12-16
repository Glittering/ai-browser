import { describe, it, expect, vi } from 'vitest';
import { MediaInline } from '../src/main/media_inline.js';

function makeSession() {
  let filter = null;
  let listener = null;
  return {
    webRequest: {
      onHeadersReceived(nextFilter, nextListener) {
        filter = nextFilter;
        listener = nextListener;
      },
    },
    get filter() { return filter; },
    respond(details) {
      return new Promise((resolve) => listener(details, resolve));
    },
  };
}

describe('MediaInline owns the single response-header hook', () => {
  it('keeps main-frame media inlining and observes sub-frame attachments in the same hook', async () => {
    const session = makeSession();
    const onSubframeAttachment = vi.fn();
    const media = new MediaInline({
      onSubframeAttachment,
      resolveTab: () => 12,
    });

    expect(media.install(session)).toBe(true);
    expect(session.filter.resourceType).toEqual(['mainFrame', 'subFrame']);

    const main = await session.respond({
      resourceType: 'mainFrame',
      webContentsId: 1,
      url: 'https://example.com/image',
      responseHeaders: {
        'Content-Type': ['image/png'],
        'Content-Disposition': ['attachment; filename="image.png"'],
      },
    });
    expect(main.responseHeaders).toBeTruthy();
    expect(main.responseHeaders['Content-Disposition']).toBeUndefined();

    const details = {
      resourceType: 'subFrame',
      webContentsId: 1,
      url: 'https://example.com/frame-file',
      responseHeaders: {
        'Content-Type': ['image/png'],
        'Content-Disposition': ['attachment; filename="frame.png"'],
      },
    };
    const subframe = await session.respond(details);
    expect(subframe).toEqual({});
    expect(onSubframeAttachment).toHaveBeenCalledTimes(1);
    expect(onSubframeAttachment).toHaveBeenCalledWith(details);
    expect(media.stats.inlined).toBe(1);
  });

  it('observes but leaves ordinary sub-frame content unchanged', async () => {
    const session = makeSession();
    const onSubframeAttachment = vi.fn();
    const media = new MediaInline({ onSubframeAttachment });
    media.install(session);

    const result = await session.respond({
      resourceType: 'subFrame',
      webContentsId: 1,
      url: 'https://example.com/frame',
      responseHeaders: { 'Content-Type': ['text/html'] },
    });
    expect(result).toEqual({});
    expect(onSubframeAttachment).toHaveBeenCalledTimes(1);
  });

  it('disabled media inlining still keeps generic sub-frame attachment observation', async () => {
    const session = makeSession();
    const onSubframeAttachment = vi.fn();
    const media = new MediaInline({ enabled: false, onSubframeAttachment });
    media.install(session);

    const main = await session.respond({
      resourceType: 'mainFrame',
      webContentsId: 1,
      url: 'https://example.com/image',
      responseHeaders: {
        'Content-Type': ['image/png'],
        'Content-Disposition': ['attachment'],
      },
    });
    expect(main).toEqual({});

    await session.respond({
      resourceType: 'subFrame',
      webContentsId: 1,
      url: 'https://example.com/frame-file',
      responseHeaders: { 'Content-Disposition': ['attachment'] },
    });
    expect(onSubframeAttachment).toHaveBeenCalledTimes(1);
  });
});

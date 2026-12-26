import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { browserLabel, pathOnly } from '@/lib/support';
import { VideoSlot, videoEmbedUrl } from './VideoSlot';

describe('VideoSlot (VD1, G27)', () => {
  it('renders no iframe before the click, only the Play button', () => {
    const html = renderToStaticMarkup(
      <VideoSlot
        video={{ provider: 'youtube', id: 'abc123', title: 'Check in a device', durationSec: 90 }}
      />,
    );
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('youtube');
    expect(html).toContain('Play video: Check in a device, 2 minutes');
  });

  it('in the app, links to the help article in a new tab instead of playing inline (U10, OBS-2)', () => {
    const html = renderToStaticMarkup(
      <VideoSlot
        video={{ provider: 'vimeo', id: '76979871', title: 'Import walkthrough', durationSec: 60 }}
        watchHref="/help/import-customers-and-devices?market=GB&play=1#video"
      />,
    );
    expect(html).toContain('Watch video: Import walkthrough, 1 minute (opens in a new tab)');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('href="/help/import-customers-and-devices?market=GB&amp;play=1#video"');
    expect(html).not.toContain('Play video');
    expect(html).not.toContain('<iframe');
  });

  it('shows the placeholder without a video id', () => {
    const html = renderToStaticMarkup(<VideoSlot video={{ provider: 'none', title: 'Soon' }} />);
    expect(html).toContain('Video coming soon');
  });

  it('uses privacy-enhanced embeds with captions', () => {
    expect(videoEmbedUrl({ provider: 'youtube', id: 'x', title: 't' })).toMatch(
      /^https:\/\/www\.youtube-nocookie\.com\/embed\/x\?cc_load_policy=1/,
    );
    expect(videoEmbedUrl({ provider: 'vimeo', id: '1', title: 't' })).toContain('dnt=1');
  });
});

describe('support context', () => {
  it('keeps the path only and names the browser', () => {
    expect(pathOnly('/tickets/42?token=secret#x')).toBe('/tickets/42');
    expect(
      browserLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome 131 on Windows');
    expect(
      browserLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari 17 on iOS');
  });
});

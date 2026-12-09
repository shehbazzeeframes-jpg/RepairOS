import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createMockTransport, type UploadItem } from '@/lib/upload-queue';
import { PhotoGrid, photoCaption, type PhotoTile } from './PhotoGrid';
import { SignaturePad } from './SignaturePad';
import { SmsSegmentIndicator, smsSegmentTone } from './SmsSegmentIndicator';
import { UploadDropzone, UploadRow } from './UploadDropzone';

const render = (node: React.ReactNode) => renderToStaticMarkup(node);

const photo = (over: Partial<PhotoTile> = {}): PhotoTile => ({
  id: 'a1',
  thumbUrl: '/t.jpg',
  fullUrl: '/f.jpg',
  alt: 'Photo 1 of T-1042',
  caption: 'Crack top left',
  uploadedBy: 'Sam',
  uploadedAtText: '10:42',
  visibility: 'INTERNAL',
  containsPersonalData: false,
  deletion: 'own',
  ...over,
});

describe('SmsSegmentIndicator', () => {
  it('shows segments as a count badge with characters and encoding', () => {
    const html = render(<SmsSegmentIndicator characters={142} segments={1} encoding="GSM7" />);
    expect(html).toContain('1 SMS');
    expect(html).toContain('142 characters · GSM-7');
    expect(html).toContain('data-variant="neutral"');
  });

  it('warns above 2 segments and blocks above 4', () => {
    expect(smsSegmentTone(2)).toBe('neutral');
    expect(smsSegmentTone(3)).toBe('warning');
    expect(smsSegmentTone(5)).toBe('error');
    const html = render(<SmsSegmentIndicator characters={700} segments={5} encoding="GSM7" />);
    expect(html).toContain('data-variant="error"');
    expect(html).toContain('Too long: 5 parts');
  });

  it('names the characters that forced Unicode', () => {
    const html = render(
      <SmsSegmentIndicator
        characters={80}
        segments={2}
        encoding="UCS2"
        unicodeCharacters={['’', '😀']}
      />,
    );
    expect(html).toContain('Unicode');
    expect(html).toContain('“’” “😀”');
  });

  it('shows what a manual send uses from the allowance', () => {
    const html = render(
      <SmsSegmentIndicator
        characters={200}
        segments={2}
        encoding="GSM7"
        allowance={{ remaining: 41, total: 300 }}
      />,
    );
    expect(html).toContain('Uses 2 of 41 left this month');
  });
});

describe('PhotoGrid', () => {
  it('shows an empty state', () => {
    expect(render(<PhotoGrid photos={[]} canEdit />)).toContain('No photos yet');
  });

  it('renders lightbox triggers with visibility badges (icon + text)', () => {
    const html = render(
      <PhotoGrid
        canEdit
        photos={[photo(), photo({ id: 'a2', visibility: 'CUSTOMER', containsPersonalData: true })]}
      />,
    );
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('Internal');
    expect(html).toContain('Customer');
    expect(html).toContain('Shows a person or personal data');
    expect(html).toContain('All (2)');
    expect(html).toContain('Customer-visible (1)');
    expect(html).toContain('Actions for Photo 1 of T-1042');
  });

  it('hides staff detail on the public page', () => {
    const html = render(
      <PhotoGrid canEdit={false} isPublic photos={[photo({ visibility: 'CUSTOMER' })]} />,
    );
    expect(html).not.toContain('Internal');
    expect(html).not.toContain('All (1)');
    expect(photoCaption(photo(), true)).toBe('Crack top left');
    expect(photoCaption(photo())).toBe('Crack top left · Sam, 10:42');
  });
});

describe('SignaturePad', () => {
  it('renders a labelled pad with Clear disabled when empty', () => {
    const html = render(<SignaturePad label="Customer signature" description="Terms v3" />);
    expect(html).toContain('aria-label="Customer signature: empty"');
    expect(html).toContain('touch-action:none');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*Clear/);
  });

  it('asks for a larger signature after a too-short attempt', () => {
    expect(render(<SignaturePad label="Sig" hasError />)).toContain('Sign a little larger');
  });
});

describe('UploadDropzone', () => {
  it('offers camera capture, a dropzone and the remaining count', () => {
    const html = render(<UploadDropzone transport={createMockTransport()} alreadyOnTicket={3} />);
    expect(html).toContain('Take photo');
    expect(html).toContain('capture="environment"');
    expect(html).toContain('17 of 20 left');
  });

  it('is disabled at the limit', () => {
    const html = render(<UploadDropzone transport={createMockTransport()} alreadyOnTicket={20} />);
    expect(html).toContain('20 photos per ticket');
  });

  const row = (over: Partial<UploadItem>) =>
    render(
      <UploadRow
        item={{
          id: '1',
          name: 'front.jpg',
          size: 1,
          status: 'uploading',
          progress: 0.4,
          attempts: 1,
          ...over,
        }}
        onRetry={() => {}}
        onRemove={() => {}}
      />,
    );

  it('shows progress while uploading', () => {
    expect(row({})).toContain('aria-valuenow="40"');
  });

  it('offers Retry only for retryable failures', () => {
    expect(row({ status: 'failed', error: 'Upload interrupted', isRetryable: true })).toContain(
      'Retry front.jpg',
    );
    expect(row({ status: 'failed', error: 'Not a photo', isRetryable: false })).not.toContain(
      'Retry front.jpg',
    );
  });
});

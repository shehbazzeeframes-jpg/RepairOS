import type { Metadata } from 'next';
import { NotFoundView } from '@/components/NotFoundView';
import { RootDocument, rootViewport } from './root-document';

/*
 * The app has several root layouts (staff app, public status page, unsubscribe), so a URL that matches no route
 * gets this whole-document 404 (next.config.ts `experimental.globalNotFound`).
 */
export const metadata: Metadata = { title: 'Page not found · RepairOS' };
export const viewport = rootViewport;

export default function GlobalNotFound() {
  return (
    <RootDocument lang="en">
      <NotFoundView />
    </RootDocument>
  );
}

import type { ReactNode } from 'react';
import { RootDocument, rootMetadata, rootViewport } from '../../root-document';

export const metadata = rootMetadata;
export const viewport = rootViewport;

/** Email unsubscribe: the API tells it only the shop name, so English (every market's locale is en-*). */
export default function UnsubscribeLayout({ children }: { children: ReactNode }) {
  return <RootDocument lang="en">{children}</RootDocument>;
}

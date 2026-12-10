import type { ReactNode } from 'react';
import { RootDocument, rootMetadata, rootViewport } from '../root-document';

export const metadata = rootMetadata;
export const viewport = rootViewport;

export default function RootLayout({ children }: { children: ReactNode }) {
  return <RootDocument lang="en">{children}</RootDocument>;
}

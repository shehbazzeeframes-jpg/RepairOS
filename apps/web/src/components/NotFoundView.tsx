'use client';

import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Layout } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';

export function NotFoundView() {
  return (
    <Layout height="auto" contentWidth={592}>
      <VStack padding={8}>
        <EmptyState
          headingLevel={1}
          title="Page not found"
          description="This page doesn't exist or has moved."
          actions={<Button label="Go to RepairOS" href="/" />}
        />
      </VStack>
    </Layout>
  );
}

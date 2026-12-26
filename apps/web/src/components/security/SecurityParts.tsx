'use client';

/*
 * Sprint 7 security composites (spec sprint7 §0.1): TotpQrCode (U2), OneTimeCodeField, BackupCodesBlock. Astryx has no
 * QR code: the `qrcode` package's module matrix becomes one SVG path filled with a semantic token, inside an Astryx
 * light Theme so the code stays dark-on-light (readable by phone cameras) in every colour mode.
 */

import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { Theme } from '@astryxdesign/core/theme';
import { ArrowDownTrayIcon, PrinterIcon } from '@heroicons/react/24/outline';
import QRCode from 'qrcode';
import { useMemo, useRef, type Ref } from 'react';
import { defaultThemeSlug, themes } from '../../../astryx-themes';
import { backupCodesText, normaliseBackup, normaliseTotp } from '@/lib/account-security';

/** One SVG path ("M x y h1 v1 h-1 z" per dark module) for `text`, plus the module count. Pure, unit-tested. */
export function qrPath(text: string): { size: number; d: string } {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const data = qr.modules.data;
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) d += `M${x} ${y}h1v1h-1z`;
    }
  }
  return { size, d };
}

const QUIET = 2;

export function TotpQrCode({ uri, size = 200 }: { uri: string; size?: number }) {
  const { size: modules, d } = useMemo(() => qrPath(uri), [uri]);
  const box = modules + QUIET * 2;
  return (
    <Center>
      <Theme theme={themes[defaultThemeSlug]} mode="light">
        <Card padding={4}>
          <svg
            role="img"
            aria-label="QR code for your authenticator app. If you can't scan it, use the setup key below."
            viewBox={`${-QUIET} ${-QUIET} ${box} ${box}`}
            width={Math.max(160, size)}
            height={Math.max(160, size)}
            shapeRendering="crispEdges"
          >
            <path d={d} fill="var(--color-text-primary)" />
          </svg>
        </Card>
      </Theme>
    </Center>
  );
}

/**
 * 6-digit TOTP (or backup code) field: numeric keyboard, one-time-code autofill, spaces and dashes dropped, submits on
 * the 6th digit (§3.4).
 */
export function OneTimeCodeField({
  mode,
  value,
  onChange,
  onComplete,
  label,
  error,
  isDisabled,
  hasAutoFocus,
  description,
  inputRef,
  onEnter,
}: {
  mode: 'totp' | 'backup';
  value: string;
  onChange: (v: string) => void;
  onComplete?: (code: string) => void;
  label?: string;
  error?: string | null;
  isDisabled?: boolean;
  hasAutoFocus?: boolean;
  description?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Enter in the field (forms whose submit button sits in the dialog footer). */
  onEnter?: () => void;
}) {
  const totp = mode === 'totp';
  return (
    <TextInput
      ref={inputRef}
      label={label ?? (totp ? '6-digit code' : 'Backup code')}
      value={value}
      inputMode={totp ? 'numeric' : 'text'}
      autoComplete={totp ? 'one-time-code' : 'off'}
      placeholder={totp ? undefined : 'xxxxx-xxxxx'}
      hasSpellCheck={false}
      hasAutoFocus={hasAutoFocus}
      isDisabled={isDisabled}
      description={description}
      onEnter={onEnter}
      status={error ? { type: 'error', message: error } : undefined}
      onChange={(raw) => {
        const next = totp ? normaliseTotp(raw) : normaliseBackup(raw);
        onChange(next);
        if (totp && next.length === 6 && next !== value) onComplete?.(next);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && value) {
          e.preventDefault();
          onComplete?.(value);
        }
      }}
    />
  );
}

/** Backup codes in a CodeBlock (two columns of five, Copy built in) + Download (.txt) + Print. */
export function BackupCodesBlock({ codes, email }: { codes: readonly string[]; email: string }) {
  const showToast = useToast();
  const printRef = useRef<Window | null>(null);
  const half = Math.ceil(codes.length / 2);
  const lines = Array.from({ length: half }, (_, i) => [codes[i], codes[i + half]].filter(Boolean).join('    '));
  const text = backupCodesText(codes, email);
  return (
    <VStack gap={2}>
      <CodeBlock code={lines.join('\n')} title="Backup codes" hasLanguageLabel={false} size="md" width="100%" onCopy={() => showToast({ body: 'Copied' })} />
      <HStack gap={2}>
        <Button
          label="Download"
          variant="secondary"
          size="sm"
          icon={<Icon icon={ArrowDownTrayIcon} size="sm" />}
          onClick={() => {
            const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = 'repairos-backup-codes.txt';
            a.hidden = true;
            document.body.append(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
          }}
        />
        <Button
          label="Print"
          variant="secondary"
          size="sm"
          icon={<Icon icon={PrinterIcon} size="sm" />}
          onClick={() => {
            // A blank window with the codes as plain preformatted text: nothing else of the app is printed.
            const w = window.open('', '_blank', 'noopener=no');
            printRef.current = w;
            if (!w) return showToast({ body: "Couldn't open the print window. Use Download instead.", type: 'error' });
            const pre = w.document.createElement('pre');
            pre.textContent = text;
            w.document.title = 'RepairOS backup codes';
            w.document.body.append(pre);
            w.print();
          }}
        />
      </HStack>
    </VStack>
  );
}

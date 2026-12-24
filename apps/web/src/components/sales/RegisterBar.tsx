'use client';

/* RegisterBar, register picker and RequireSession (spec sprint5 §3.2, §3.3, §4.6). */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { CashMovementKind, Register } from '@repairos/contracts';
import { useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { useRegister, type RegisterState } from '@/lib/register';
import { sessionStatusText } from '@/lib/sales-display';
import { useSession } from '@/lib/shop-context';
import { SessionStatus } from './Badges';
import { CashMovementDialog, CloseRegisterDialog, OpenRegisterDialog } from './RegisterDialogs';
import { WriteButton } from '@/components/billing/BillingBanner';

type DialogState = { kind: 'open' } | { kind: 'move'; move: CashMovementKind } | { kind: 'close'; sessionId: string } | null;

export function RegisterBar({ reg }: { reg: RegisterState }) {
  const can = useCan();
  const [dialog, setDialog] = useState<DialogState>(null);
  const r = reg.register;
  if (reg.isLoading) return null;
  if (!r) {
    return reg.active.length === 0 ? (
      <Text color="secondary">No register yet. Add one in Settings → Sales & registers.</Text>
    ) : null;
  }
  const s = r.openSession;
  const operate = can('register.operate');
  return (
    <HStack gap={3} vAlign="center" wrap="wrap" role="group" aria-label="Register">
      {reg.active.length > 1 ? (
        <Selector
          label="Register"
          isLabelHidden
          size="sm"
          value={r.id}
          onChange={(v) => v && reg.choose(v)}
          options={reg.active.map((x) => ({ value: x.id, label: x.name, description: x.openSession ? `Open · ${x.openSession.openedByName}` : 'Closed' }))}
        />
      ) : (
        <Text weight="medium">{r.name}</Text>
      )}
      <SessionStatus session={s} />
      {operate ? (
        s ? (
          <MoreMenu
            label="Register actions"
            alignment="end"
            items={[
              { label: 'Pay in…', onClick: () => setDialog({ kind: 'move', move: 'PAY_IN' }) },
              { label: 'Pay out…', onClick: () => setDialog({ kind: 'move', move: 'PAY_OUT' }) },
              { type: 'divider' },
              { label: 'Close register…', onClick: () => setDialog({ kind: 'close', sessionId: s.id }) },
              { label: 'Register page', href: '/sales/register' },
            ]}
          />
        ) : (
          <WriteButton label="Open register" size="sm" variant="primary" onClick={() => setDialog({ kind: 'open' })} />
        )
      ) : null}
      {dialog?.kind === 'open' ? <OpenRegisterDialog register={r} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === 'move' && s ? <CashMovementDialog kind={dialog.move} register={r} sessionId={s.id} onClose={() => setDialog(null)} /> : null}
      {/* Keyed on the session it opened for: the closed result stays up after the register refreshes to Closed. */}
      {dialog?.kind === 'close' ? (
        <CloseRegisterDialog register={r} sessionId={dialog.sessionId} onClose={() => setDialog(null)} onOpenNew={() => setDialog({ kind: 'open' })} />
      ) : null}
    </HStack>
  );
}

/** §3.3: "Which register is this computer?" — required when > 1 active register and no valid choice. */
export function RegisterPicker({ reg }: { reg: RegisterState }) {
  const { shop } = useSession();
  const can = useCan();
  const [value, setValue] = useState(reg.active[0]?.id ?? '');
  if (!reg.needsPicker) return null;
  return (
    <Dialog isOpen onOpenChange={() => undefined} purpose="required" width={440}>
      <DialogHeader title="Which register is this computer?" />
      <VStack gap={4} padding={6}>
        {reg.archivedName ? <Text>{`${reg.archivedName} was archived. Choose another one.`}</Text> : null}
        <RadioList label="Register" value={value} onChange={setValue}>
          {reg.active.map((r) => (
            <RadioListItem key={r.id} value={r.id} label={r.name} description={sessionStatusText(r.openSession, shop)} />
          ))}
        </RadioList>
        <Text color="secondary">This is saved in this browser. You can change it in the Sales header.</Text>
        {can('settings.manage') ? <Link href="/settings/sales#registers">Add or rename registers</Link> : null}
        <HStack hAlign="end">
          <Button label="Use this register" variant="primary" isDisabled={!value} onClick={() => reg.choose(value)} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

/**
 * §4.6: shown wherever money moves. Closed → warning banner + Open register (the caller's input is kept: the dialog
 * opens on top). `error` lets a dialog show the banner after `409 REGISTER_SESSION_REQUIRED/CLOSED`.
 */
export function RequireSession({ register, title = 'Open the register to take payment', reason }: { register: Register | null; title?: string; reason?: 'closed_now' }) {
  const can = useCan();
  const [open, setOpen] = useState(false);
  if (!register) return <Banner status="warning" title="Choose a register first" description="Pick this computer's register in the Sales header." />;
  if (register.openSession && !reason) return null;
  return (
    <>
      <Banner
        status={reason ? 'error' : 'warning'}
        title={reason ? `${register.name} was just closed. Open it again to continue.` : title}
        description={reason ? undefined : `${register.name} is closed.`}
        endContent={can('register.operate') ? <WriteButton label="Open register" size="sm" variant="primary" onClick={() => setOpen(true)} /> : undefined}
      />
      {open ? <OpenRegisterDialog register={register} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export { useRegister };

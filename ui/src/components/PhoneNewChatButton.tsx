import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { AgentKind } from '@shared/api';
import { AGENT_LABEL } from '@shared/labels';
import { IcPlus } from '../icons2';
import { chatAgentChoices } from '../lib/agent';
import { newChatHint } from '../lib/dockplace';
import { createLongPress, type LongPressController } from '../lib/longpress';
import { useStore } from '../store';
import { AgentLaunchMenu, openAgentMenuFromAnchor, openAgentMenuFromEvent, type AgentMenuAt } from './AgentLaunchMenu';

export interface PhoneNewChatButtonProps {
  className: string;
  chatOpening: boolean;
  /** Closes an open menu when the parent surface changes (e.g. SessionPicker opens over PhoneSummaryBar). */
  dismissKey?: boolean;
  /** Launches a new chat: undefined — default agent (short tap), explicit agent — one-off choice from menu. */
  onLaunch: (agent?: AgentKind) => void;
  /** Button content (icon + «Чат»). */
  children: ReactNode;
}

/**
 * «+ Чат» on the phone (T-325, ui/design/phone-sessions.md): a short tap opens a new chat with the default agent; a
 * touch long-press (or a mouse right-click on a narrow PC window) opens the menu of installed agents above all sheets
 * without changing saved defaults.
 */
export function PhoneNewChatButton({ className, chatOpening, dismissKey, onLaunch, children }: PhoneNewChatButtonProps) {
  const settings = useStore((s) => s.settings);
  const repoRoot = useStore((s) => s.repo?.root ?? null);
  const looseNew = settings?.settings.chat_loose === true;
  const chatChoices = useMemo(() => chatAgentChoices(settings, looseNew), [settings, looseNew]);
  const newChat = newChatHint(looseNew);
  const canPickAgent = !chatOpening && chatChoices.length > 0;
  const canPickRef = useRef(canPickAgent);
  canPickRef.current = canPickAgent;
  const btnRef = useRef<HTMLButtonElement>(null);
  const [chatMenu, setChatMenu] = useState<AgentMenuAt | null>(null);

  const longPressRef = useRef<LongPressController | null>(null);
  const detachPendingRef = useRef<(() => void) | null>(null);
  const detachReleaseRef = useRef<(() => void) | null>(null);
  if (!longPressRef.current) {
    longPressRef.current = createLongPress({
      onTrigger: (pointerId) => {
        detachPendingRef.current?.();
        const next = openAgentMenuFromAnchor(btnRef.current, canPickRef.current, pointerId);
        if (next) setChatMenu(next);
      },
    });
  }

  const detachAll = () => {
    detachPendingRef.current?.();
    detachReleaseRef.current?.();
  };

  useEffect(() => {
    if (!canPickAgent) {
      longPressRef.current?.cancel();
      detachPendingRef.current?.();
    }
    if ((!chatChoices.length || chatOpening) && chatMenu) setChatMenu(null);
  }, [canPickAgent, chatChoices.length, chatOpening, chatMenu]);

  useEffect(() => {
    setChatMenu(null);
  }, [repoRoot, dismissKey]);

  useEffect(
    () => () => {
      detachAll();
      longPressRef.current?.dispose();
    },
    [],
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const lp = longPressRef.current!;
    if (!lp.down(e, canPickAgent)) {
      if (!lp.isPending()) detachPendingRef.current?.();
      return;
    }
    detachAll();
    const onMove = (ev: PointerEvent) => {
      if (lp.move(ev)) detachAll();
    };
    const onOtherDown = (ev: PointerEvent) => {
      if (lp.otherDown(ev.pointerId)) detachAll();
    };
    const onScroll = () => {
      lp.cancel();
      detachAll();
    };
    const onBlur = () => {
      lp.blur();
      detachAll();
    };
    const onUp = (ev: PointerEvent) => {
      lp.up(ev.pointerId);
      if (!lp.isPending()) detachPendingRef.current?.();
      if (!lp.isPending() && !lp.isHeld()) detachReleaseRef.current?.();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onOtherDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    detachPendingRef.current = () => {
      detachPendingRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onOtherDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
    detachReleaseRef.current = () => {
      detachReleaseRef.current = null;
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  };

  return (
    <>
      <button
        ref={btnRef}
        className={className}
        disabled={chatOpening}
        title={newChat.label}
        aria-haspopup={chatChoices.length ? 'menu' : undefined}
        aria-expanded={chatChoices.length ? !!chatMenu : undefined}
        onPointerDown={onPointerDown}
        onClick={(e) => {
          if (longPressRef.current?.consumeClick()) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          onLaunch();
        }}
        onContextMenu={(e) => {
          const pointer = (e.nativeEvent as Partial<PointerEvent>).pointerType;
          if (longPressRef.current?.blocksContextMenu(pointer)) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          const next = openAgentMenuFromEvent(e, canPickAgent);
          if (next) setChatMenu(next);
        }}
      >
        {children}
      </button>
      <AgentLaunchMenu
        at={chatMenu}
        choices={chatChoices}
        disabled={chatOpening}
        trigger={btnRef}
        heading={newChat.label}
        ariaLabel={newChat.label}
        itemLabel={(agent) => AGENT_LABEL[agent]}
        icon={<IcPlus />}
        portal
        overSheet
        onPick={(agent) => onLaunch(agent)}
        onClose={() => setChatMenu(null)}
      />
    </>
  );
}

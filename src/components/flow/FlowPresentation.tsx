import React, { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';

import { createPortal } from 'react-dom';

export type FlowPresentation = 'compact' | 'command';

const Context = createContext<FlowPresentation>('compact');

export function FlowPresentationProvider({
  value,
  children
}: {
  value: FlowPresentation;
  children: React.ReactNode;
}): React.ReactElement {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useFlowPresentation(): FlowPresentation {
  return useContext(Context);
}

type FlowBackState = {
  activeBack?: () => void;
  setActiveBack: React.Dispatch<React.SetStateAction<(() => void) | undefined>>;
  activeTitle?: React.ReactNode;
  setActiveTitle: React.Dispatch<React.SetStateAction<React.ReactNode | undefined>>;
};

const CommandFlowBackContext = createContext<FlowBackState | null>(null);

export function CommandFlowBackProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const [activeBack, setActiveBack] = useState<() => void>();
  const [activeTitle, setActiveTitle] = useState<React.ReactNode>();
  return (
    <CommandFlowBackContext.Provider value={{ activeBack, setActiveBack, activeTitle, setActiveTitle }}>
      {children}
    </CommandFlowBackContext.Provider>
  );
}

export const useCommandFlowBack = () => useContext(CommandFlowBackContext);

export function useRegisterCommandFlowBack(onBack?: () => void): void {
  const command = useFlowPresentation() === 'command';
  const setActiveBack = useCommandFlowBack()?.setActiveBack;
  useLayoutEffect(() => {
    if (!command || !onBack || !setActiveBack) return;
    setActiveBack(() => onBack);
    return () => setActiveBack(current => (current === onBack ? undefined : current));
  }, [command, onBack, setActiveBack]);
}

export function useRegisterCommandFlowTitle(title?: React.ReactNode): void {
  const command = useFlowPresentation() === 'command';
  const setActiveTitle = useCommandFlowBack()?.setActiveTitle;
  useLayoutEffect(() => {
    if (!command || title === undefined || !setActiveTitle) return;
    setActiveTitle(title);
    return () => setActiveTitle(current => (current === title ? undefined : current));
  }, [command, title, setActiveTitle]);
}

type SlotOwner = {
  id: symbol;
  footer: boolean;
  summary: boolean;
  headerCenter: boolean;
  headerActions: boolean;
};
export type WorkbenchSlots = {
  footerHost: HTMLElement | null;
  summaryHost: HTMLDivElement | null;
  headerCenterHost: HTMLDivElement | null;
  headerActionsHost: HTMLDivElement | null;
  active: symbol | undefined;
  activeHeader: symbol | undefined;
  register: (id: symbol, footer: boolean, summary: boolean) => () => void;
  registerHeader: (id: symbol, headerCenter: boolean, headerActions: boolean) => () => void;
};

const SlotContext = createContext<WorkbenchSlots | null>(null);

export function useCommandWorkbenchSlotsState() {
  const [owners, setOwners] = useState<SlotOwner[]>([]);
  const owner = owners.findLast(item => item.footer || item.summary);
  const headerOwner = owners.findLast(item => item.headerCenter || item.headerActions);
  const [footerHost, setFooterHost] = useState<HTMLElement | null>(null);
  const [summaryHost, setSummaryHost] = useState<HTMLDivElement | null>(null);
  const [headerCenterHost, setHeaderCenterHost] = useState<HTMLDivElement | null>(null);
  const [headerActionsHost, setHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const register = useCallback((id: symbol, footer: boolean, summary: boolean) => {
    setOwners(current => [...current, { id, footer, summary, headerCenter: false, headerActions: false }]);
    return () => setOwners(current => current.filter(item => item.id !== id));
  }, []);
  const registerHeader = useCallback((id: symbol, headerCenter: boolean, headerActions: boolean) => {
    setOwners(current => [...current, { id, footer: false, summary: false, headerCenter, headerActions }]);
    return () => setOwners(current => current.filter(item => item.id !== id));
  }, []);
  return {
    owner,
    headerOwner,
    footerHost,
    setFooterHost,
    summaryHost,
    setSummaryHost,
    headerCenterHost,
    setHeaderCenterHost,
    headerActionsHost,
    setHeaderActionsHost,
    slotContextValue: {
      footerHost,
      summaryHost,
      headerCenterHost,
      headerActionsHost,
      active: owner?.id,
      activeHeader: headerOwner?.id,
      register,
      registerHeader
    } satisfies WorkbenchSlots
  };
}

export function CommandWorkbenchSlotsProvider({
  value,
  children
}: {
  value: WorkbenchSlots;
  children: React.ReactNode;
}): React.ReactElement {
  return <SlotContext.Provider value={value}>{children}</SlotContext.Provider>;
}

/** Keep authored controls in their controller's React context while WorkbenchLayout owns their placement. */
export function useCommandWorkbenchSlots(footer: React.ReactNode, summary?: React.ReactNode): React.ReactNode {
  const slots = useContext(SlotContext);
  const owner = useRef(Symbol('command-workbench-slots'));
  const hasFooter = footer != null;
  const hasSummary = summary != null;
  const register = slots?.register;
  useLayoutEffect(() => {
    if (!register || (!hasFooter && !hasSummary)) return;
    return register(owner.current, hasFooter, hasSummary);
  }, [register, hasFooter, hasSummary]);

  if (!slots)
    return (
      <>
        {summary}
        {footer}
      </>
    );
  if (slots.active !== owner.current) return null;
  return (
    <>
      {hasSummary && slots.summaryHost && createPortal(summary, slots.summaryHost)}
      {hasFooter && slots.footerHost && createPortal(footer, slots.footerHost)}
    </>
  );
}

/** Portal lens switcher + actions into the Command Workbench header without losing controller context. */
export function useCommandWorkbenchHeaderSlots(
  headerCenter: React.ReactNode,
  headerActions?: React.ReactNode
): { portaled: boolean; node: React.ReactNode } {
  const slots = useContext(SlotContext);
  const owner = useRef(Symbol('command-workbench-header-slots'));
  const hasCenter = headerCenter != null;
  const hasActions = headerActions != null;
  const registerHeader = slots?.registerHeader;
  useLayoutEffect(() => {
    if (!registerHeader || (!hasCenter && !hasActions)) return;
    return registerHeader(owner.current, hasCenter, hasActions);
  }, [registerHeader, hasCenter, hasActions]);

  if (!slots) {
    return {
      portaled: false,
      node: (
        <>
          {headerCenter}
          {headerActions}
        </>
      )
    };
  }
  if (slots.activeHeader !== owner.current) {
    return { portaled: true, node: null };
  }
  return {
    portaled: true,
    node: (
      <>
        {hasCenter && slots.headerCenterHost && createPortal(headerCenter, slots.headerCenterHost)}
        {hasActions && slots.headerActionsHost && createPortal(headerActions, slots.headerActionsHost)}
      </>
    )
  };
}

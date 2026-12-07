export interface E2ESavePlanDocumentInput {
  title: string;
  suggestedFileName: string;
  content: string;
}

export interface E2EHookProvider {
  getQuickReplyHandler: () => ((text: string, sourceTurnId?: string) => boolean) | null;
  getResumeExecutionHandler: () => (() => Promise<boolean>) | null;
  getSavePlanDocumentHandler: () => ((document: E2ESavePlanDocumentInput) => Promise<boolean>) | null;
  initializeScenarios?: () => (() => void) | undefined;
}

let activeProvider: E2EHookProvider | null = null;

export function registerE2EHookProvider(provider: E2EHookProvider | null): void {
  activeProvider = provider;
}

export function getE2EQuickReplyHandler():
  ((text: string, sourceTurnId?: string) => boolean) | null {
  return activeProvider?.getQuickReplyHandler() ?? null;
}

export function getE2EResumeExecutionHandler(): (() => Promise<boolean>) | null {
  return activeProvider?.getResumeExecutionHandler() ?? null;
}

export function getE2ESavePlanDocumentHandler():
  ((document: E2ESavePlanDocumentInput) => Promise<boolean>) | null {
  return activeProvider?.getSavePlanDocumentHandler() ?? null;
}

export function initializeRegisteredE2EScenarios(): {
  handled: boolean;
  cleanup?: () => void;
} {
  if (!activeProvider?.initializeScenarios) {
    return { handled: false };
  }
  return {
    handled: true,
    cleanup: activeProvider.initializeScenarios(),
  };
}

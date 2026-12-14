/** Host veto for the selected user. Never grants authority, selects a substitute or changes existing cards. */
let disabled: ((userId: string) => boolean) | null = null;
export function setApprovalPromptDisabled(fn: typeof disabled): void {
  disabled = fn;
}
export function approvalPromptDisabled(userId: string): boolean {
  return disabled?.(userId) ?? false;
}

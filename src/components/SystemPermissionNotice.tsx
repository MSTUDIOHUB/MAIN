import { systemPermissionCopy, type SystemPermissionArea } from "../lib/systemPermission";
import { IconShield } from "./Icons";

/** The operating system owns the actual decision on the Mac. */
export function SystemPermissionNotice({ area, language }: { area: SystemPermissionArea; language: "zh" | "en" }) {
  const copy = systemPermissionCopy(area, language);
  return <div className="system-permission-notice" data-testid="system-permission-notice" role="alert">
    <strong><IconShield className="permission-shield" aria-hidden="true" />{copy.title}</strong>
    <div>{copy.detail}</div>
  </div>;
}

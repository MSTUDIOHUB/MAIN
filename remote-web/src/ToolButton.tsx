import type { ButtonHTMLAttributes, ReactNode } from "react";

export function ToolButton({ label, icon, className = "", type = "button", ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; icon: ReactNode }) {
  return <button {...props} type={type} className={"rw-action " + className}
    aria-label={label} title={label}>{icon}</button>;
}

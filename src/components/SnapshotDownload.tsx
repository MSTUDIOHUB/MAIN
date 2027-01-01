import { useState } from "react";
import { downloadSnapshot } from "../lib/chat/snapshot";
import { IconCheck, IconDownload } from "./Icons";
import "./TurnOutputs.css";

export function SnapshotDownload({ name, bytes, language }: { name: string; bytes: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>; language: "zh" | "en" }) {
  const [state, setState] = useState<"busy" | "error" | "done">();
  const zh = language === "zh";
  const label = (zh ? "下载本轮快照 " : "Download snapshot ") + name;
  return <>
    <button type="button" className="output-action" data-testid="turn-output-download" title={label} aria-label={label}
      disabled={state === "busy"} onClick={async () => {
        setState("busy");
        try { setState(await downloadSnapshot(name, await bytes()) ? "done" : undefined); }
        catch { setState("error"); }
      }}>{state === "done" ? <IconCheck className="size-4" /> : <IconDownload className="size-4" />}</button>
    {state === "error" && <span role="alert">{zh ? "未能保存，请重试" : "Save failed. Retry."}</span>}
  </>;
}

import { useEffect, useState } from "react";
import { IconCheck, IconCopy, IconPhone, IconRefresh } from "../../src/components/Icons";
import { iconLabel } from "./iconLabel";
import { isDirectLan } from "./transport";
import { REMOTE_PROTOCOL_VERSION } from "./protocol";

const help = {
  checking: "正在检查中继服务…",
  open: "此中继无需邀请码。",
  invite: "请在电脑上填写管理员提供的邀请码，手机只需扫码。",
  legacy: "请根据电脑端的提示连接。如需邀请码，请联系中继管理员。",
  closed: "此中继尚未开放注册，请联系管理员启用后重试。",
  unavailable: "无法确认此地址提供 MAIN 中继服务，请检查网络和地址或联系管理员。",
  incompatible: "中继版本与当前网页不兼容，请联系管理员更新服务。",
};

type RelayMode = keyof typeof help;

async function checkRelay(signal: AbortSignal): Promise<RelayMode> {
  const response = await fetch("/health", {
    signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
  });
  if (!response.ok) return "unavailable";
  const data = await response.json();
  if (data?.ok !== true || (data.service !== undefined && data.service !== "main-remote-relay")) return "unavailable";
  if (data.protocolVersion !== REMOTE_PROTOCOL_VERSION) return "incompatible";
  if (["open", "invite", "closed"].includes(data.registrationMode)) return data.registrationMode;
  // Older relays can refuse all registrations even with inviteRequired=false.
  if (data.inviteRequired === true) return "invite";
  return data.inviteRequired === false ? "legacy" : "unavailable";
}

export function PairingGuide() {
  if (!isDirectLan) return <RelayPairingGuide />;
  return <main className="pair-guide">
    <div className="pair-content">
      <h1><IconPhone className="icon" />局域网直连</h1>
      <ol>
        <li>
          <h2>连接同一个可信局域网</h2>
          <p>在电脑端 MAIN 打开「系统设置 → 手机远程控制 → 局域网直连」，确认直连已开启。</p>
          <div className="pair-address"><code>{location.origin}</code></div>
        </li>
        <li>
          <h2>核对地址和证书</h2>
          <p>如果浏览器提示证书不受信任，请对照电脑显示的地址和 SHA-256 指纹。无法核对或指纹不符时，请停止连接。</p>
        </li>
        <li>
          <h2>扫描电脑上的配对二维码</h2>
          <p>请在五分钟内用系统相机扫码。配对链接仅供本人使用，电脑地址变化后需要重新配对。</p>
        </li>
      </ol>
    </div>
  </main>;
}

function RelayPairingGuide() {
  const [mode, setMode] = useState<RelayMode>("checking");
  const [attempt, setAttempt] = useState(0);
  const [copy, setCopy] = useState<"idle" | "done" | "manual">("idle");
  const warning = mode === "closed" || mode === "unavailable" || mode === "incompatible";
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    queueMicrotask(async () => {
      if (!active) return;
      const status = await checkRelay(controller.signal).catch(() => "unavailable" as const);
      clearTimeout(timer);
      if (active) setMode(status);
    });
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [attempt]);

  useEffect(() => {
    if (copy !== "done") return;
    const timer = setTimeout(() => setCopy("idle"), 2500);
    return () => clearTimeout(timer);
  }, [copy]);

  async function copyOrigin() {
    try {
      await navigator.clipboard.writeText(location.origin);
      setCopy("done");
    } catch {
      setCopy("manual");
    }
  }

  return <main className="pair-guide">
    <div className="pair-content">
      <h1><IconPhone className="icon" />连接电脑上的 MAIN</h1>
      <ol>
        <li>
          <h2>在电脑上设置中继</h2>
          <p>打开 MAIN 的「系统设置 → 手机远程控制」，填入下方地址。</p>
          <div className="pair-address">
            <code>{location.origin}</code>
            <button type="button" {...iconLabel(copy === "done" ? "已复制" : "复制中继地址")} onClick={copyOrigin}>
              {copy === "done" ? <IconCheck className="icon" /> : <IconCopy className="icon" />}
            </button>
          </div>
          {copy === "manual" && <p role="status">浏览器无法自动复制，请手动选中上方地址复制。</p>}
          <div className={warning ? "pair-health warning" : "pair-health"}>
            <span role="status">{help[mode]}</span>
            {warning && <button type="button" {...iconLabel("重新检查中继")} onClick={() => {
              setMode("checking");
              setAttempt(n => n + 1);
            }}><IconRefresh className="icon" /></button>}
          </div>
        </li>
        <li>
          <h2>在电脑上生成二维码</h2>
          <p>点击「连接并生成二维码」。如果电脑已连接，请点击「生成配对二维码」。</p>
        </li>
        <li>
          <h2>用手机相机扫码</h2>
          <p>在 5 分钟内扫描电脑上的二维码，点开相机提示的链接即可进入工作台。请勿分享二维码或配对链接。</p>
        </li>
      </ol>
    </div>
  </main>;
}

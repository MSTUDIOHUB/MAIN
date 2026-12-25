import { useRef, useState, type MouseEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { IconBook, IconClose, IconExternalLink } from "./Icons";

export const accountTokenPage = "https://dash.cloudflare.com/?to=/:account/api-tokens";
export const userTokenPage = "https://dash.cloudflare.com/profile/api-tokens";
export const tokenPage = accountTokenPage;

export function CloudflareLink({ url, label }: { url: string; label: string }) {
  const [failed, setFailed] = useState(false);
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (!isTauri()) return;
    event.preventDefault();
    setFailed(false);
    void openUrl(url).catch(() => setFailed(true));
  }
  return <>
    <a href={url} target="_blank" rel="noreferrer" onClick={follow}>
      {label}<IconExternalLink className="size-3" aria-hidden="true" />
    </a>
    {failed && <span className="remote-feedback" role="alert"> {url}</span>}
  </>;
}

export default function RelaySetupGuide({ isEn }: { isEn: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="relay-guide-trigger" aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}>
      <IconBook className="size-3.5" aria-hidden="true" />
      {isEn ? "Cloudflare setup guide" : "Cloudflare 自建指南"}
    </button>
    <dialog ref={dialog} className="settings-guide relay-guide" aria-labelledby="relay-guide-heading">
      <header>
        <h3 className="settings-heading" id="relay-guide-heading">
          {isEn ? "Host your own MAIN relay on Cloudflare" : "在 Cloudflare 自建 MAIN 中继"}
        </h3>
        <button type="button" className="settings-close" aria-label={isEn ? "Close guide" : "关闭指南"}
          onClick={() => dialog.current?.close()}>
          <IconClose className="size-4" aria-hidden="true" />
        </button>
      </header>
      <div className="relay-guide-body">
        <p className="settings-help">{isEn
          ? "For access across networks. If you already have a relay, connect directly. On the same trusted Wi-Fi you can also use Direct LAN."
          : "适用于跨网络连接。已有中继可直接连接，手机和电脑在同一可信网络时也可用局域网直连。"}</p>
        <ol>
          <li>
            <h4 className="settings-label">{isEn ? "Prepare your Cloudflare account" : "准备 Cloudflare 账号"}</h4>
            <p>{isEn ? "Sign in to the " : "登录"}<CloudflareLink url="https://dash.cloudflare.com/"
              label={isEn ? "Cloudflare dashboard" : "Cloudflare 控制台"} />
              {isEn ? " and open Workers & Pages. Set up your workers.dev subdomain and copy the address, e.g. "
                : "，进入 Workers & Pages。设置并复制你的 workers.dev 子域名，例如 "}<code>alice.workers.dev</code>{isEn ? "." : "。"}</p>
            <p><CloudflareLink url={accountTokenPage} label={isEn ? "Create an API token" : "创建 API 令牌"} />
              {isEn
                ? " via Manage account → Settings → Access management → Account API tokens (or "
                : "：在控制台左侧进入「管理账户 → 设置 → 访问管理 → 账户 API 令牌」（或点击右上角头像进入"}
              <CloudflareLink url={userTokenPage} label={isEn ? "Profile → API Tokens" : "个人资料 → API 令牌"} />
              {isEn
                ? "). Click Create token, then use the “Edit Cloudflare Workers” template, or choose Start from scratch with Workers Scripts (Write/Edit) and Account Settings (Read), scoped to this single account."
                : "）。点击「创建令牌」，可直接选择「Edit Cloudflare Workers」模板，或选「从头开始」添加「Workers 脚本：写入/编辑」与「账户设置：读取」权限，资源仅限定这一个账户。"}</p>
          </li>
          <li>
            <h4 className="settings-label">{isEn ? "Paste the address and deploy" : "填入地址，一键部署"}</h4>
            <p>{isEn
              ? "Paste the address in MAIN, choose One-click deploy and enter the token. Check the full address and confirm. MAIN publishes the bundled web app and invite-only relay. No source download or terminal is needed."
              : "把地址粘贴到 MAIN，点击「一键部署」，填入令牌并核对完整地址。确认后，MAIN 会发布内置的手机网页和仅限邀请码的中继。无需下载源码或打开终端。"}</p>
          </li>
          <li>
            <h4 className="settings-label">{isEn ? "Scan the QR code" : "用手机扫码"}</h4>
            <p>{isEn
              ? "MAIN saves the generated invite and verified Cloudflare token in this computer’s encrypted credential storage for future one-click updates, checks the relay, then connects. Scan the QR code with your phone. You can clear the saved token anytime in MAIN or revoke it in Cloudflare."
              : "MAIN 会生成邀请码，并将校验通过的 Cloudflare 令牌保存在本机加密凭证存储中供后续一键更新使用，检查中继后自动连接。用自己的手机扫描二维码即可配对。可随时在 MAIN 中清除已保存令牌，或在 Cloudflare 撤销。"}</p>
          </li>
        </ol>
      </div>
      <footer className="settings-footer">
        <button type="button" className="settings-button is-primary" onClick={() => {
          dialog.current?.close();
          document.getElementById("remote-relay")?.focus();
        }}>
          {isEn ? "Enter relay address" : "去填写地址"}
        </button>
      </footer>
    </dialog>
  </>;
}

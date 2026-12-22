import { useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { RemoteStateView } from "./RemoteControlSettings";
import { CloudflareLink, tokenPage } from "./RelaySetupGuide";

const stages: Record<string, [string, string]> = {
  account: ["正在核对账号和子域名…", "Checking the account and subdomain…"],
  worker: ["正在核对 Worker…", "Checking the Worker…"],
  assets: ["正在上传手机网页…", "Uploading the mobile web app…"],
  version: ["正在配置中继和邀请码…", "Configuring the relay and invitation…"],
  publish: ["正在发布中继…", "Publishing the relay…"],
};

const errors: Record<string, [string, string]> = {
  deploy_address: ["请输入自己的 workers.dev 子域名或新 Worker 的完整地址。", "Enter your workers.dev subdomain or the full address of a new Worker."],
  deploy_token: ["请检查令牌是否有效，并确认有 Workers 脚本编辑权限。", "Check that the token is valid and has Workers Scripts edit permission."],
  deploy_scope: ["请将令牌的账户资源限定为一个 Cloudflare 账户。", "Scope the token to one Cloudflare account."],
  deploy_domain: ["地址与令牌所属账号不符。请在 Workers & Pages 核对子域名。", "Check that the workers.dev subdomain belongs to the token’s account."],
  deploy_busy: ["请先关闭当前远程连接，或等待本次部署完成。", "Turn off the current remote connection or wait for deployment to finish."],
  deploy_bundle: ["当前版本缺少内置中继，请更新 MAIN。", "This build lacks a bundled relay. Update MAIN."],
  deploy_storage: ["无法保存中继凭据。请检查本机凭据存储和 Cloudflare 中的 Worker 状态。", "Could not save credentials. Check local credential storage and the Worker in Cloudflare."],
  deploy_network: ["连接 Cloudflare 中断。请检查网络，再用同一地址重试。", "Cloudflare connection interrupted. Check your network and retry with the same address."],
  deploy_rate: ["Cloudflare 请求过于频繁，请稍后重试。", "Cloudflare rate limit reached. Try again later."],
  deploy_conflict: ["该 Worker 已存在或已被更改。请直接连接已有中继，或使用新的 Worker 名称。", "This Worker exists or has changed. Connect to the existing relay or choose another Worker name."],
  deploy_create: ["无法创建 Worker。请在 Cloudflare 检查名称是否已占用、账号权限及配额。", "Could not create a Worker. Check name availability, permissions and limits in Cloudflare."],
  deploy_assets: ["手机网页上传失败，请用同一地址重新部署。", "Mobile upload failed. Retry with the same address."],
  deploy_version: ["未能配置中继。请在 Cloudflare 检查 Workers 和 Durable Objects 权限及配额，再用同一地址重试。", "Check Workers and Durable Objects permissions and limits, then retry with the same address."],
  deploy_publish: ["Cloudflare 未确认发布。请检查 Worker 状态，再用同一地址重试。", "No release confirmation. Check the Worker in Cloudflare and retry with the same address."],
};

export function deploymentOrigin(value: string) {
  const labels = value.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "").split(".");
  if (labels.length === 3) labels.unshift("main");
  if (labels.length !== 4 || labels[2] !== "workers" || labels[3] !== "dev") return "";
  if (!labels.slice(0, 2).every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
  return "https://" + labels.join(".");
}

interface Props {
  address: string;
  disabled: boolean;
  isEn: boolean;
  onPublished: (state: RemoteStateView) => void;
}

export default function RelayDeployment({ address, disabled, isEn, onPublished }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  const [stage, setStage] = useState("");
  const [failure, setFailure] = useState("");
  const origin = deploymentOrigin(address);
  const lang = isEn ? 1 : 0;

  function clear() {
    if (input.current) input.current.value = "";
    setReady(false);
  }

  async function publish() {
    if (!origin || !dialog.current?.open || disabled || stage || !input.current?.value.trim()) return;
    const apiToken = input.current.value.trim();
    clear();
    setFailure("");
    setStage("account");
    try {
      const progress = new Channel<string>(value => {
        if (Object.prototype.hasOwnProperty.call(stages, value)) setStage(current => current && value);
      });
      const saved = await invoke<RemoteStateView>("remote_control_deploy_relay", { origin, apiToken, progress });
      if (saved?.relayUrl !== origin || !saved.hasInviteCode || saved.enabled) throw new Error();
      if (!dialog.current?.open) return;
      dialog.current.close();
      onPublished(saved);
    } catch (error) {
      // Never render an arbitrary IPC or HTTP error beside an account credential.
      const code = typeof error === "string" ? error : error instanceof Error ? error.message : "";
      setFailure(Object.prototype.hasOwnProperty.call(errors, code) ? errors[code][lang] : isEn
        ? "Could not confirm the deployment. Check your Worker in Cloudflare before retrying."
        : "未能确认部署结果，请先在 Cloudflare 检查 Worker 状态。");
    } finally {
      setStage("");
    }
  }

  return <>
    <button className="settings-button" type="button" aria-haspopup="dialog"
      disabled={disabled || !address.trim()} onClick={() => {
        setFailure("");
        clear();
        dialog.current?.showModal();
        input.current?.focus();
      }}>{isEn ? "One-click deploy" : "一键部署"}</button>
    <dialog className="settings-guide relay-guide" aria-labelledby="relay-publish-heading" ref={dialog}
      onClose={clear} onCancel={event => { if (stage) event.preventDefault(); }}>
      <header>
        <h3 className="settings-heading" id="relay-publish-heading">{isEn ? "Deploy to Cloudflare" : "部署到 Cloudflare"}</h3>
      </header>
      <div className="relay-guide-body settings-block">
        {origin ? <>
          <p>{isEn ? "Publish the bundled phone web app and invite-only relay at" : "将在以下地址发布手机网页和仅限邀请码的中继"}</p>
          <code className="relay-publish-origin">{origin}</code>
          <p className="settings-help">{isEn
            ? "Creates a public Worker in your account using your Cloudflare quota. Existing services are left untouched. MAIN will check the relay and connect."
            : "将在你的账号中创建公开访问的 Worker，使用该账号的 Cloudflare 配额。不会覆盖已有服务。发布后 MAIN 会检查中继并自动连接。"}</p>
          {stage ? <p role="status" className="settings-label">{stages[stage][lang]}</p> : <>
            <div className="settings-actions justify-between">
              <label htmlFor="cloudflare-token" className="settings-label">{isEn ? "Cloudflare API token" : "Cloudflare API 令牌"}</label>
              <CloudflareLink url={tokenPage} label={isEn ? "Create token" : "创建令牌"} />
            </div>
            <input ref={input} id="cloudflare-token" autoComplete="off" autoCapitalize="off" spellCheck={false}
              className="settings-field" type="password" maxLength={512}
              onChange={e => setReady(!!e.target.value.trim())} />
            <p className="settings-help">{isEn
              ? "Use a short-lived token scoped to Account → Workers Scripts → Edit for this account only. MAIN sends it only to Cloudflare, never saves it or passes it to a model."
              : "令牌权限选「账户 → Workers 脚本 → 编辑」，仅授权这个账户。令牌仅发给 Cloudflare，MAIN 不保存，也不发给模型。"}</p>
          </>}
          {failure && <p className="remote-feedback" role="alert">{failure}</p>}
        </> : <p>{errors.deploy_address[lang]}<br /><code>alice.workers.dev</code> · <code>main.alice.workers.dev</code></p>}
      </div>
      <footer className="settings-footer">
        <button className="settings-button" type="button" disabled={!!stage}
          onClick={() => dialog.current?.close()}>{isEn ? "Back" : "返回"}</button>
        {origin && <button className="settings-button is-primary" type="button" disabled={!ready || !!stage || disabled}
          onClick={() => void publish()}>{stage ? (isEn ? "Deploying…" : "部署中…") : (isEn ? "Publish & connect" : "确认发布并连接")}</button>}
      </footer>
    </dialog>
  </>;
}

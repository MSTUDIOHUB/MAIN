import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { IconCopy, IconRefresh, IconShield } from "./Icons";
import ToggleSwitch from "./ToggleSwitch";
import RelaySetupGuide from "./RelaySetupGuide";
import RelayDeployment, { deploymentOrigin } from "./RelayDeployment";
import "./RemoteControlSettings.css";

interface RemotePushConfig {
  webPushEnabled: boolean;
  barkEnabled: boolean;
  ntfyEnabled: boolean;
  includeToolName: boolean;
}

interface PairedPhoneMeta {
  phoneId: string;
  name: string;
  platform: string;
  pairedAt: number;
  lastSeenAt?: number | null;
  revoked: boolean;
  revocationConfirmed?: boolean;
  relayUrl?: string;
  lanDirect?: boolean;
}

export interface RemoteStateView {
  enabled: boolean;
  lan?: { origin: string; fingerprint: string } | null;
  relayUrl: string;
  roomId: string;
  roomEpoch: number;
  connectionStatus: string;
  statusMessage: string;
  pairingRegistered?: boolean;
  pairingError?: string | null;
  onlinePhoneIds: string[];
  missingPairingKeyIds?: string[];
  minimizeToTray: boolean;
  keepAwake: boolean;
  push: RemotePushConfig;
  pairedPhones: PairedPhoneMeta[];
  credentialStorageMode: string;
  keychainAccessRequired?: boolean;
  relayResumePending?: boolean;
  hasInviteCode: boolean;
  hasBarkUrl: boolean;
  hasNtfyUrl: boolean;
  hasNtfyToken: boolean;
  hasCloudflareApiToken?: boolean;
}

interface PushChannelResult {
  channel: "Web Push" | "Bark" | "ntfy";
  status: string;
  sent: number;
  failed: number;
  httpStatus?: number | null;
}

function describePush(result: PushChannelResult, isEn: boolean) {
  const { channel, status, sent, failed, httpStatus } = result;
  const details: Record<string, string> = {
    no_subscription: isEn ? "No subscriptions" : "暂无订阅",
    not_configured: isEn ? "Not configured" : "未配置",
    revocation_pending: isEn ? "Waiting for device removal" : "等待中继确认设备撤销",
    offline: isEn ? "Relay disconnected" : "中继未连接",
    unconfirmed: isEn ? "Relay receipt timed out" : "等待中继回执超时，结果未知",
  };
  const counts = isEn ? `Service accepted ${sent}, failed ${failed}` : `服务端接受 ${sent} 条，失败 ${failed} 条`;
  return `${channel} · ${details[status] ?? counts}${httpStatus ? ` (HTTP ${httpStatus})` : ""}`;
}

interface RemotePairingResult {
  svg: string;
  pairingUrl: string;
  expiresAt: number;
  roomId: string;
}

interface RemoteAuditEntry {
  ts: number;
  event: string;
  phoneId?: string;
  phoneName?: string;
  action?: string;
  sessionKey?: string;
  turnId?: string;
  runId?: string;
  requestId?: string;
  ok: boolean;
  reason?: string;
}

const STORAGE_MODE_LABEL: Record<string, { zh: string; en: string }> = {
  keychain: { zh: "macOS 系统钥匙串", en: "macOS Keychain" },
  dpapi: { zh: "Windows DPAPI 加密存储", en: "Windows DPAPI" },
  restricted_file: { zh: "受限权限本地文件 (0600)", en: "Restricted local file (0600)" },
};

const STATUS_LABEL: Record<string, { zh: string; en: string; tone: string; nativeMessage?: string }> = {
  connected: { zh: "已加密连接", en: "Connected (E2EE)", tone: "is-success", nativeMessage: "已安全连接（端到端加密）" },
  connecting: { zh: "连接中…", en: "Connecting…", tone: "is-warning", nativeMessage: "正在连接中继服务器…" },
  reconnecting: { zh: "重连中…", en: "Reconnecting…", tone: "is-warning", nativeMessage: "连接已断开，正在重连…" },
  disconnected: { zh: "未连接", en: "Disconnected", tone: "" },
  disabled: { zh: "未启用", en: "Off", tone: "" },
  error: { zh: "连接异常", en: "Connection error", tone: "is-error" },
};

type FeedbackArea = keyof RemotePushConfig | "connection" | "pairing" | "devices" | "relay" | "invite" | "push" | "bark" | "ntfy" | "background" | "audit";
type Feedback = { area: FeedbackArea; ok: boolean; text: string };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

interface RelayStatus {
  origin: string;
  registrationMode: "open" | "invite" | "closed";
}

// Newly published workers.dev routes can take a moment to propagate. Only
// repeat anonymous checks, never the publish, enable or pairing operations.
async function probeRelay(relayUrl: string, published: boolean, mounted: () => boolean) {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await invoke<RelayStatus>("remote_control_probe_relay", { relayUrl });
    } catch (error) {
      if (!published || attempt >= 3 || Date.now() - started >= 12_000 ||
          !/^relay_(dns|network|http_(404|5\d\d))$/.test(errorText(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      if (!mounted()) throw error;
    }
  }
}

function lanHelp(error: unknown, en: boolean) {
  const code = errorText(error);
  if (code.includes("remote_control_lan_") && /not found|unknown command/i.test(code)) {
    return en ? "Update or restart MAIN to use Direct LAN." : "请更新或重启 MAIN，以使用局域网直连。";
  }
  const messages: Record<string, [string, string]> = {
    lan_unavailable: ["未找到本机局域网地址。连接可信网络后刷新。", "No LAN address found. Join a trusted network and refresh."],
    lan_assets_missing: ["当前版本缺少直连网页资源，请重新构建或安装 MAIN。", "Direct LAN web files are missing. Rebuild or reinstall MAIN."],
    lan_invalid_address: ["该地址已不可用，请刷新并重新选择。", "This address is unavailable. Refresh and select the current address."],
    lan_bind_failed: ["无法监听该地址，请检查端口占用或刷新地址后重试。", "Cannot listen on this address. Check for a busy port or refresh the address and retry."],
    lan_certificate_failed: ["无法加载本机 HTTPS 证书。请检查本地凭证存储或改用云中继。", "Cannot load the local HTTPS certificate. Check credential storage or use the cloud relay."],
    lan_already_active: ["局域网直连已开启。请重新打开设置查看当前状态。", "LAN access is already on. Reopen settings to check its status."],
    lan_stop_relay_first: ["请先关闭云中继再开启直连。", "Turn off the cloud relay before starting LAN access."],
    lan_server_stopped: ["局域网直连已停止，请检查网络后重新开启。", "LAN access stopped. Check the network and start it again."],
  };
  return messages[code.split(/[:：\s]/)[0]]?.[en ? 1 : 0] ?? code;
}

function relayHelp(code: string, en: boolean) {
  if (code.includes("remote_control_probe_relay") && /not found|unknown command/i.test(code)) {
    return en ? "Update or restart MAIN to use the new connection flow." : "请更新或重启 MAIN，以使用新的中继连接流程。";
  }
  const messages: Record<string, [string, string]> = {
    invalid_relay_url: ["请填写完整的 HTTPS 中继地址，不要粘贴配对链接。", "Enter the HTTPS relay address, not a pairing link."],
    relay_http_404: ["找不到 MAIN 中继（HTTP 404）。请核对地址。如果是自己搭建的服务，请确认已发布 MAIN 中继并启用该域名。", "Relay not found (HTTP 404). Check the address, deployment and domain."],
    relay_http_403: ["中继拒绝访问（HTTP 403）。请联系管理员检查访问策略。", "Access denied (HTTP 403). Ask the administrator to check the access policy."],
    not_main_relay: ["此地址没有返回 MAIN 中继信息。请向提供者核对地址。", "This address did not return a MAIN relay response. Check with your provider."],
    upgrade_relay: ["当前中继版本不匹配，请联系管理员更新服务。", "Incompatible relay version. Contact the administrator to update it."],
    registration_closed: ["此中继尚未开放注册，请联系管理员。", "Registration is closed. Please contact the administrator."],
    invalid_invite_code: ["请检查邀请码并重新连接。", "Check the invite code and reconnect."],
    relay_network: ["无法连接中继，请检查地址、网络和 HTTPS 证书。", "Check the address, network and TLS certificate."],
    relay_dns: ["无法解析或访问该地址，请检查域名及网络。", "Cannot resolve or access the relay. Check its domain and network."],
    relay_timeout: ["中继响应超时，请检查网络后重试。", "The relay timed out. Check your network and retry."],
  };
  const known = messages[code.split("：")[0]];
  if (known) return known[en ? 1 : 0];
  const http = /^relay_http_(\d{3})$/.exec(code);
  if (http) return (en ? "Check the relay address or contact the administrator" : "请核对中继地址或联系管理员") + " (HTTP " + http[1] + ")";
  return code;
}

export function RemoteControlSettings({ language }: { language: "zh" | "en" }) {
  const isEn = language === "en";
  const [state, setState] = useState<RemoteStateView | null>(null);
  const [selectLan, setSelectLan] = useState(false);
  const [addresses, setAddresses] = useState<string[] | null>(null);
  const [addressError, setAddressError] = useState("");
  const [ip, setIp] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [relayDraft, setRelayDraft] = useState<string | null>(null);
  const [inviteDraft, setInviteDraft] = useState("");
  const [inviteOrigin, setInviteOrigin] = useState("");
  const [waitingFor, setWaitingFor] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [updatingRelay, setUpdatingRelay] = useState(false);
  const [registering, setRegistering] = useState(false);
  const mounted = useRef(false);
  const [barkDraft, setBarkDraft] = useState("");
  const [ntfyUrlDraft, setNtfyUrlDraft] = useState("");
  const [ntfyTokenDraft, setNtfyTokenDraft] = useState("");
  const [pairing, setPairing] = useState<(RemotePairingResult & { relay: string; knownPhones: Set<string> }) | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [audit, setAudit] = useState<RemoteAuditEntry[]>([]);
  const [auditError, setAuditError] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushResults, setPushResults] = useState<PushChannelResult[] | null>(null);
  const lan = state?.lan;
  // The host owns the active connection. Only an idle host may follow the
  // mode selected in this dialog.
  const lanMode = state?.enabled ? !!lan : selectLan;
  const chooseAddress = lanMode && !state?.enabled;

  useEffect(() => {
    if (!chooseAddress) return;
    let disposed = false;
    setAddresses(null);
    setAddressError("");
    void invoke<string[]>("remote_control_lan_addresses").then(list => {
      if (disposed) return;
      if (!list?.length) throw new Error("lan_unavailable");
      setAddresses(list);
      setIp(previous => list.includes(previous) ? previous : list.length === 1 ? list[0] : "");
    }).catch(error => {
      if (disposed) return;
      setAddresses([]);
      setIp("");
      setAddressError(errorText(error));
    });
    return () => { disposed = true; };
  }, [chooseAddress, refresh]);

  const loadState = useCallback(async () => {
    setFeedback(null);
    try {
      const next = await invoke<RemoteStateView>("remote_control_get_state");
      if (!next) throw new Error(isEn ? "Remote control is unavailable." : "远程控制服务暂不可用。");
      setState(next);
    } catch (err) {
      setFeedback({ area: "connection", ok: false, text: errorText(err) });
    }
  }, [isEn]);

  const loadAudit = useCallback(async () => {
    try {
      const rows = await invoke<RemoteAuditEntry[]>("remote_control_read_audit_log", { limit: 50 });
      setAudit(rows ?? []);
      setAuditError("");
    } catch (err) {
      setAuditError(errorText(err));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadState();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<RemoteStateView>("remote-control-status", (event) => {
      if (!disposed) setState(event.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch((err) => {
      if (!disposed) setFeedback({ area: "connection", ok: false, text: errorText(err) });
    });
    return () => {
      mounted.current = false;
      disposed = true;
      unlisten?.();
    };
  }, [loadState]);

  const canReadAudit = !!state && !state.keychainAccessRequired;
  useEffect(() => {
    if (canReadAudit) void loadAudit();
  }, [canReadAudit, loadAudit]);

  // Pairing is single use. A newly paired phone consumes the code before the countdown ends.
  const connected = state?.enabled && state.connectionStatus === "connected";
  const pairingCurrent = !!pairing && !!state?.enabled && !state.pairingError && state.relayUrl === pairing.relay &&
    state.roomId === pairing.roomId && !state.pairedPhones.some((phone) => !pairing.knownPhones.has(phone.phoneId));
  const pairingActive = pairingCurrent && connected && state?.pairingRegistered !== false;
  useEffect(() => {
    if (!pairing) return;
    if (!pairingCurrent) {
      setPairing(null);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
      setRemainingSec(left);
      if (left === 0) setPairing(null);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairing, pairingCurrent]);

  async function runAction(area: FeedbackArea, operation: () => Promise<void>, message?: string) {
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      if (message) setFeedback({ area, ok: true, text: message });
    } catch (err) {
      setFeedback({ area, ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  function updateConfig(area: FeedbackArea, input: Record<string, unknown>, message?: string) {
    return runAction(area, async () => {
      const next = await invoke<RemoteStateView>("remote_control_update_config", { input });
      setState(next);
      if (input.relayUrl !== undefined) setRelayDraft(null);
      if (area === "invite") setInviteDraft("");
      if (area === "bark") setBarkDraft("");
      if (area === "ntfy") {
        setNtfyUrlDraft("");
        setNtfyTokenDraft("");
      }
    }, message);
  }

  function createPairing() {
    if (!state || !connected || registering) return;
    setPairing(null);
    setRegistering(true);
    void runAction("pairing", async () => {
      const result = await invoke<RemotePairingResult>("remote_control_create_pairing");
      setPairing({ ...result, relay: state.relayUrl, knownPhones: new Set(state.pairedPhones.map((phone) => phone.phoneId)) });
      void loadAudit();
    }).finally(() => setRegistering(false));
  }

  // Only a user-initiated connection can request a QR. A reconnect or opening
  // settings must never create a new pairing token by itself.
  useEffect(() => {
    if (!waitingFor || !state) return;
    if (!state.enabled || state.relayUrl !== waitingFor || state.connectionStatus === "error") {
      setWaitingFor(undefined);
    } else if (state.connectionStatus === "connected") {
      setWaitingFor(undefined);
      createPairing();
    }
  }, [waitingFor, state?.enabled, state?.connectionStatus, state?.relayUrl]);
  useEffect(() => {
    if (!waitingFor) return;
    const timer = setTimeout(() => {
      setWaitingFor(undefined);
      setFeedback({ area: "relay", ok: false, text: relayHelp("relay_timeout", isEn) });
    }, 35_000);
    return () => clearTimeout(timer);
  }, [waitingFor, isEn]);

  function connectAndPair(published?: RemoteStateView) {
    const current = published ?? state;
    const relayUrl = published?.relayUrl ?? relay.trim();
    if (!current || disabled || !relayUrl || waitingFor) return;
    if (published) {
      setState(published);
      setRelayDraft(null);
      setInviteDraft("");
      setInviteOrigin("");
    }
    setChecking(true);
    void runAction("relay", async () => {
      try {
        const status = await probeRelay(relayUrl, !!published, () => mounted.current);
        if (!mounted.current) return;
        if (!status?.origin || !["open", "invite", "closed"].includes(status.registrationMode)) throw new Error("not_main_relay");
        if (status.registrationMode === "closed") throw new Error("registration_closed");
        const { origin } = status;
        const same = origin === current.relayUrl;
        if (published && (!same || status.registrationMode !== "invite")) throw new Error("not_main_relay");
        const invite = !published && status.registrationMode === "invite" && (same || inviteOrigin === origin) ? inviteDraft.trim() : "";
        if (status.registrationMode === "invite" && !invite && (!same || !current.hasInviteCode || current.statusMessage?.startsWith("invalid_invite_code"))) {
          setInviteOrigin(origin);
          setRelayDraft(origin);
          return;
        }
        if (current.relayUrl && !same && current.enabled && current.pairedPhones.some(p => !p.revoked) &&
            !window.confirm(isEn ? "Switch relays? This disconnects phones on the previous relay." : "更换中继会断开原中继上的手机，确认切换？")) return;
        setChecking(false);
        const next = await invoke<RemoteStateView>("remote_control_update_config", {
          input: { relayUrl: origin, enabled: true, ...(invite ? { inviteCode: invite } : {}) },
        });
        if (!mounted.current) return;
        setRelayDraft(null);
        setInviteDraft("");
        setInviteOrigin("");
        setState(next);
        setWaitingFor(origin);
      } catch (err) {
        if (published) throw new Error(isEn
          ? "Published. MAIN could not verify the connection. Wait a moment and connect again without redeploying."
          : "已发布，暂时无法验证连接。请稍后点击「连接并生成二维码」，无需重新部署。");
        throw new Error(relayHelp(errorText(err), isEn));
      }
    }).finally(() => setChecking(false));
  }

  async function pauseForRelayUpdate() {
    setUpdatingRelay(true);
    const next = await invoke<RemoteStateView>("remote_control_update_config", { input: { enabled: false } });
    if (mounted.current) setState(next);
  }

  async function clearCloudflareToken() {
    const next = await invoke<RemoteStateView>("remote_control_update_config", {
      input: { clearCloudflareApiToken: true },
    });
    if (mounted.current) setState(next);
  }

  function reconnectAfterRelayUpdate(saved: RemoteStateView) {
    setUpdatingRelay(false);
    if (!saved?.relayUrl) return;
    setState(saved);
    setRelayDraft(null);
    setInviteDraft("");
    setInviteOrigin("");
    const hasPaired = saved.pairedPhones.some(p => !p.revoked);
    if (!hasPaired) {
      connectAndPair(saved);
      return;
    }
    setChecking(true);
    void runAction("relay", async () => {
      try {
        const status = await probeRelay(saved.relayUrl, true, () => mounted.current);
        if (!mounted.current) return;
        if (!status?.origin || status.origin !== saved.relayUrl || status.registrationMode === "closed") {
          throw new Error("not_main_relay");
        }
        if (status.registrationMode === "invite" && (!saved.hasInviteCode || saved.statusMessage?.startsWith("invalid_invite_code"))) {
          setInviteOrigin(saved.relayUrl);
          setRelayDraft(saved.relayUrl);
          return;
        }
        const next = await invoke<RemoteStateView>("remote_control_update_config", {
          input: { relayUrl: saved.relayUrl, enabled: true },
        });
        if (!mounted.current) return;
        setState(next);
        setFeedback({
          area: "connection",
          ok: true,
          text: isEn ? "Relay updated and reconnecting." : "中继已更新，正在重新连接。",
        });
      } catch {
        throw new Error(isEn
          ? "Updated, but MAIN could not verify the connection. Wait a moment and reconnect without redeploying."
          : "已更新，暂时无法验证连接。请稍后重新连接，无需重新部署。");
      }
    }).finally(() => setChecking(false));
  }

  function changeMode(nextLan: boolean) {
    if (disabled || state?.enabled || nextLan === lanMode) return;
    setSelectLan(nextLan);
    setInviteDraft("");
    setInviteOrigin("");
    setFeedback(null);
    setPushResults(null);
  }

  function startLan() {
    if (disabled || !chooseAddress || !addresses?.includes(ip)) return;
    void runAction("connection", async () => {
      try {
        const next = await invoke<RemoteStateView>("remote_control_lan_start", { ip });
        if (!mounted.current) return;
        if (!next?.lan || !next.enabled) throw new Error("lan_server_stopped");
        setState(next);
        setWaitingFor(next.lan.origin);
      } catch (error) {
        throw new Error(lanHelp(error, isEn));
      }
    });
  }

  function toggleConnection(enabled: boolean) {
    setWaitingFor(undefined);
    if (!lanMode) {
      void updateConfig("connection", { enabled });
    } else if (lan && !enabled) {
      void runAction("connection", async () => {
        try {
          const next = await invoke<RemoteStateView>("remote_control_lan_stop");
          setSelectLan(true);
          setState(next);
          setPairing(null);
          setPushResults(null);
        } catch (error) {
          throw new Error(lanHelp(error, isEn));
        }
      });
    }
  }

  function revokePhone(phoneId: string) {
    void runAction("devices", async () => {
      setRemoving(phoneId);
      setState(await invoke<RemoteStateView>("remote_control_revoke_phone", { phoneId }));
      void loadAudit();
    });
  }

  async function testPush() {
    setPushBusy(true);
    setPushResults(null);
    setFeedback(null);
    try {
      const results = await invoke<PushChannelResult[]>("remote_control_test_push");
      if (!Array.isArray(results)) throw new Error(isEn ? "Missing push receipts." : "未收到通道回执。");
      setPushResults(results);
    } catch (error) {
      setFeedback({ area: "push", ok: false, text: errorText(error) });
    } finally {
      setPushBusy(false);
    }
  }

  function notice(area: FeedbackArea) {
    if (feedback?.area !== area) return null;
    return <p className="settings-help remote-feedback" role={feedback.ok ? "status" : "alert"}>{feedback.text}</p>;
  }

  if (state?.keychainAccessRequired) {
    const resume = state.relayResumePending;
    const requestAccess = () => runAction("connection", async () => {
      try {
        const next = await invoke<RemoteStateView>("remote_control_request_keychain_access");
        if (!next || next.keychainAccessRequired) throw new Error();
        setState(next);
      } catch (error) {
        if (errorText(error) === "remote_keychain_busy") {
          throw new Error(isEn ? "A request is already in progress." : "正在等待上一次授权请求完成。");
        }
        throw new Error(isEn
          ? "Couldn’t access remote credentials. Check Keychain access and try again."
          : "未能读取远程凭据，请检查钥匙串访问权限后重试。");
      }
    });

    return (
      <div className="settings-page remote-settings" data-testid="remote-control-settings">
        <section className="settings-card">
          <div className="settings-block">
            <div>
              <h4 className="settings-label settings-actions">
                <IconShield className="size-4" aria-hidden="true" />
                {isEn ? "macOS Keychain" : "macOS 钥匙串"}
              </h4>
              <p className="settings-help" id="remote-keychain-purpose">{isEn
                ? "MAIN uses Keychain to store and retrieve phone pairing keys, relay credentials and notification tokens. macOS may ask for your login password."
                : "MAIN 通过钥匙串保存和读取手机配对密钥、中继凭据和推送令牌。点击授权后，macOS 可能会要求输入登录密码。"}</p>
            </div>
            <div className="settings-actions">
              <button type="button" className="settings-button is-primary" data-testid="remote-keychain-authorize"
                aria-describedby="remote-keychain-purpose remote-keychain-effect" aria-busy={busy}
                disabled={busy} onClick={() => void requestAccess()}>
                {busy ? (isEn ? "Waiting for macOS…" : "等待 macOS 授权…")
                  : resume ? (isEn ? "Allow and reconnect" : "授权并恢复连接")
                  : (isEn ? "Allow Keychain access" : "授权访问钥匙串")}
              </button>
              <span className="settings-help" id="remote-keychain-effect">
                {resume ? (isEn ? "Your saved relay connection is paused." : "上次启用的云中继已暂停。")
                  : (isEn ? "Remote control stays off until you connect." : "授权后仍需手动开启远程控制。")}
              </span>
            </div>
            {notice("connection")}
          </div>
        </section>
      </div>
    );
  }

  const disabled = busy || !!waitingFor || !state;
  const relay = relayDraft ?? state?.relayUrl ?? "";
  const status = STATUS_LABEL[state?.enabled ? state.connectionStatus : "disabled"] ?? STATUS_LABEL.disconnected;
  const storage = state && STORAGE_MODE_LABEL[state.credentialStorageMode];
  const activePhones = state?.pairedPhones.filter((phone) => !phone.revoked) ?? [];
  const pending = state?.pairedPhones.filter((phone) => phone.revoked && phone.revocationConfirmed === false) ?? [];
  const removed = state?.pairedPhones.find((p) => p.phoneId === removing && p.revoked && p.revocationConfirmed);
  const onlinePhones = new Set(state?.enabled ? state.onlinePhoneIds : []);
  const missingKeys = new Set(state?.missingPairingKeyIds);
  const phonesHere = activePhones.filter(phone => !!phone.lanDirect === !!lan && phone.relayUrl === state?.relayUrl);
  // After a successful rescan, keep the old row marked without prompting again.
  const needsPairing = phonesHere.length > 0 && phonesHere.every(phone => missingKeys.has(phone.phoneId));
  const onlineCount = activePhones.filter((phone) => onlinePhones.has(phone.phoneId)).length;
  // Users who removed their last device still need notifications and audit history.
  const firstPair = !state?.pairedPhones.length;
  const requestInvite = !!inviteOrigin || (relayDraft === null && state?.statusMessage?.startsWith("invalid_invite_code"));
  const showSetup = state && !lanMode && !updatingRelay && (!connected || relayDraft !== null);
  const mainLabel = isEn ? "Enable mobile remote control" : "启用手机远程控制";
  const toolLabel = isEn ? "Include tool names in notifications" : "在通知中显示工具名称";
  const trayLabel = isEn ? "Minimize to tray on close" : "关闭窗口时最小化到托盘";
  const wakeLabel = isEn ? "Prevent computer sleep" : "阻止电脑休眠";
  const modeLabel = isEn ? "Connection method" : "连接方式";
  const refreshLabel = isEn ? "Refresh LAN addresses" : "刷新局域网地址";
  const configured = <span className="settings-status is-success">{isEn ? "Configured" : "已配置"}</span>;
  const save = isEn ? "Save" : "保存";
  const clear = isEn ? "Clear" : "清除";

  function pushSwitch(key: keyof RemotePushConfig, label: string) {
    return (
      <ToggleSwitch aria-label={label} checked={!!state?.push[key]} disabled={disabled}
        onCheckedChange={(checked) => void updateConfig(key, { push: { ...state?.push, [key]: checked } })} />
    );
  }

  return (
    <div className="settings-page remote-settings" data-testid="remote-control-settings">
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <div className="settings-actions">
              <span className="settings-label">{mainLabel}</span>
              {state && <span role="status" className={`settings-status ${status.tone}`}>
                {lan && connected ? (isEn ? "LAN active" : "直连已开启") : status[language]}
              </span>}
            </div>
            <p className="settings-help">
              {lanMode ? lan?.origin || (isEn
                ? "Connect your phone and computer to the same trusted Wi-Fi network."
                : "请将手机和电脑接入同一个可信的 Wi-Fi 网络。")
                : connected ? state.relayUrl : isEn
                ? "Enter a trusted relay address, then scan the QR code with your phone’s camera."
                : "填写可信的中继地址，连接后用手机相机扫描二维码。"}
            </p>
            {state?.enabled && !lan && state.statusMessage && state.statusMessage !== status.nativeMessage &&
              relayDraft === null && feedback?.area !== "relay" && (
              <p className={`settings-help ${state.connectionStatus === "error" ? "remote-feedback" : ""}`}
                role={state.connectionStatus === "error" ? "alert" : undefined}>{relayHelp(state.statusMessage, isEn)}</p>
            )}
            {state?.statusMessage?.startsWith("lan_") && !state.enabled && feedback?.area !== "connection" &&
              <p className="settings-help remote-feedback" role="alert">{lanHelp(state.statusMessage, isEn)}</p>}
            {notice("connection")}
          </div>
          <div className="settings-actions">
            {!state && feedback?.area === "connection" &&
              <button type="button" className="settings-button" onClick={() => void loadState()}>{isEn ? "Retry" : "重试"}</button>}
            {state && (connected || updatingRelay) && !lanMode && !showSetup && !!deploymentOrigin(state.relayUrl) && (
              <RelayDeployment
                mode="update"
                buttonLabel={isEn ? "Update relay" : "一键更新中继"}
                address={state.relayUrl}
                disabled={disabled}
                isEn={isEn}
                hasSavedToken={!!state.hasCloudflareApiToken}
                onClearSavedToken={clearCloudflareToken}
                onPrepareUpdate={pauseForRelayUpdate}
                onDialogClose={() => setUpdatingRelay(false)}
                onPublished={reconnectAfterRelayUpdate}
              />
            )}
            {connected && !lanMode && !showSetup && <button type="button" className="settings-button" disabled={disabled}
              onClick={() => { setFeedback(null); setInviteDraft(""); setRelayDraft(state.relayUrl); }}>
              {isEn ? "Change relay" : "更换中继"}
            </button>}
            {state && (state.enabled || (!lanMode && !firstPair)) && <ToggleSwitch aria-label={mainLabel} checked={state.enabled}
              disabled={busy || (!state.enabled && !state.relayUrl)}
              onCheckedChange={toggleConnection} />}
          </div>
        </div>
        {state && <div className="settings-row remote-wrap">
          <div>
            <div className="settings-label">{modeLabel}</div>
            {state.enabled && <p className="settings-help">
              {isEn ? "Turn off remote control to switch methods." : "切换前请先关闭手机远程控制。"}
            </p>}
          </div>
          <div className="settings-actions remote-method" role="group" aria-label={modeLabel}>
            {[false, true].map(local => (
              <button key={String(local)} type="button" className={`settings-button ${lanMode === local ? "is-selected" : ""}`}
                aria-pressed={lanMode === local} disabled={disabled || state.enabled} onClick={() => changeMode(local)}>
                {local ? (isEn ? "Direct LAN" : "局域网直连") : (isEn ? "Cloud relay" : "云中继")}
              </button>
            ))}
          </div>
        </div>}
        {chooseAddress && <form className="settings-block" onSubmit={e => { e.preventDefault(); startLan(); }}>
          <label className="settings-label" htmlFor="remote-lan-address">{isEn ? "This computer’s LAN address" : "本机局域网地址"}</label>
          <div className="settings-actions remote-fields">
            <select id="remote-lan-address" className="settings-field" required disabled={disabled || !addresses?.length}
              value={ip} onChange={event => { setIp(event.target.value); setFeedback(null); }}>
              <option value="" disabled>{!addresses ? (isEn ? "Looking for addresses…" : "正在查找地址…")
                : !addresses.length ? (isEn ? "No address available" : "暂无可用地址")
                : (isEn ? "Select the address on your phone’s network" : "选择与手机同网的地址")}</option>
              {addresses?.map(address => <option key={address} value={address}>{address}</option>)}
            </select>
            <button type="button" className="settings-button is-icon" aria-label={refreshLabel} title={refreshLabel}
              disabled={disabled || !addresses} onClick={() => { setFeedback(null); setRefresh(n => n + 1); }}>
              <IconRefresh className="size-3.5" aria-hidden="true" />
            </button>
            <button type="submit" className="settings-button is-primary" disabled={disabled || !addresses?.includes(ip)}>
              {isEn ? "Start LAN & generate QR code" : "开启直连并生成二维码"}
            </button>
          </div>
          {addressError && <p className="settings-help remote-feedback" role="alert">{lanHelp(addressError, isEn)}</p>}
          <p className="settings-help">{isEn
            ? "On first connection, verify this computer’s self-signed HTTPS certificate. Start LAN manually after restarting MAIN. Paired phones can reconnect at the same address."
            : "首次连接需核对本机自签 HTTPS 证书。重启 MAIN 后需手动开启直连，地址不变时已配对设备可重连。"}</p>
        </form>}
        {lan && <div className="settings-block">
          <div className="settings-actions">
            <IconShield className="size-3.5" aria-hidden="true" />
            <span className="settings-label">{isEn ? "Certificate fingerprint (SHA-256)" : "证书指纹（SHA-256）"}</span>
          </div>
          <code className="remote-fingerprint" dir="ltr">
            {/* Wrap between eight-byte groups without changing the copied fingerprint. */}
            {lan.fingerprint.match(/.{1,24}/g)?.map((part, i) => <span key={i}>{part}</span>)}
          </code>
          <p className="settings-help">{isEn
            ? "Use only trusted Wi-Fi. On your phone, trust this computer’s self-signed HTTPS certificate only if its full SHA-256 fingerprint matches. If you cannot verify or trust it, stop LAN access and use the cloud relay."
            : "仅在可信 Wi-Fi 下使用。首次扫码时，在手机的证书详情中核对完整指纹，完全一致才可信任本机自签 HTTPS 证书。无法核对或信任时，请关闭直连并改用云中继。"}</p>
        </div>}
        {showSetup && <div className="settings-block">
          <div className="settings-actions justify-between">
            <label className="settings-label" htmlFor="remote-relay">{isEn ? "Relay URL" : "中继服务器地址"}</label>
            <RelaySetupGuide isEn={isEn} />
          </div>
          <div className="settings-actions remote-fields">
            <form id="relay-connect" onSubmit={e => { e.preventDefault(); connectAndPair(); }}>
              <input id="remote-relay" className="settings-field" type="url" autoComplete="off" required spellCheck={false}
                value={relay} disabled={disabled}
                onChange={e => { setRelayDraft(e.target.value); setInviteOrigin(""); setInviteDraft(""); setFeedback(null); }} />
              {requestInvite && <>
                <label htmlFor="remote-invite" className="settings-label">{isEn ? "Invite code" : "邀请码"}</label>
                <input id="remote-invite" type="password" autoComplete="off" required value={inviteDraft} disabled={disabled}
                  className="settings-field" onChange={e => setInviteDraft(e.target.value)}
                  placeholder={isEn ? "From the relay administrator" : "请填写中继管理员提供的邀请码"} />
              </>}
              <button type="submit" className="settings-button is-primary" disabled={disabled || !relay.trim() || (!!requestInvite && !inviteDraft.trim())}>
                {checking ? (isEn ? "Checking relay…" : "检查中继…") : waitingFor ? (isEn ? "Connecting…" : "正在连接…")
                  : (isEn ? "Connect & generate QR code" : "连接并生成二维码")}
              </button>
            </form>
            {!state.enabled && !requestInvite && <RelayDeployment address={relay} disabled={disabled}
              isEn={isEn} hasSavedToken={!!state.hasCloudflareApiToken} onClearSavedToken={clearCloudflareToken}
              onPublished={(saved, updated) => updated ? reconnectAfterRelayUpdate(saved) : connectAndPair(saved)} />}
            {relayDraft !== null && !!state.relayUrl && <button type="button" className="settings-button" disabled={disabled}
              onClick={() => { setRelayDraft(null); setInviteDraft(""); setInviteOrigin(""); setFeedback(null); }}>
              {isEn ? "Cancel" : "取消"}
            </button>}
          </div>
          {requestInvite && <p className="settings-help" role="status">{isEn ? "This relay requires an invite code on the computer only." : "此中继需要邀请码，只需在电脑上填写。"}</p>}
          {notice("relay")}
        </div>}
      </div>

      {(!firstPair || connected || removed || !!state?.pairingError || feedback?.area === "pairing") && <section className="settings-group">
        <h4 className="settings-heading">{firstPair ? (isEn ? "Pair your phone" : "手机配对") : (isEn ? "Paired devices" : "已配对设备")}</h4>
        <div className="settings-card">
          <div className="settings-row remote-wrap">
            <div>
              <div className="settings-label">
                {activePhones.length
                  ? (isEn ? `${onlineCount} of ${activePhones.length} online` : `${activePhones.length} 台设备，${onlineCount} 台在线`)
                  : firstPair && pairingActive ? (isEn ? "Scan with your phone’s camera" : "用手机相机扫码")
                  : (isEn ? "No paired phones" : "暂无已配对手机")}
              </div>
              {needsPairing && !pairingActive && <p role="alert" className="settings-help remote-feedback">{isEn
                ? "This computer is missing a pairing key. Scan a new QR code with the affected phone. You can keep the existing relay."
                : "本机缺少配对密钥。请用标记为「需重新配对」的手机扫描新二维码，无需重新部署中继。"}</p>}
              <p className="settings-help">
                {!connected ? (isEn ? "Enable remote control to generate a code." : "连接成功后才能生成二维码。")
                  : pairingActive && !lan ? (isEn ? "Open the link to start using MAIN." : "点开相机识别出的链接即可使用 MAIN。")
                  : (isEn ? "Each code is valid once for five minutes." : "二维码仅可使用一次，5 分钟内有效。")}
              </p>
              {activePhones.length > 0 && !pairingActive && <p className="settings-help">{isEn
                ? "Paired devices can access all MAIN projects and chats, edit files and push code. Remove any device you no longer trust."
                : "已配对设备可访问 MAIN 全部项目和聊天，修改文件并推送代码。请移除不再信任的设备。"}</p>}
              {notice("devices")}
              {removed && <p role="status" className="settings-help remote-feedback">
                {removed.lanDirect ? (isEn ? "Device removed." : "设备已移除。")
                  : (isEn ? "The relay confirmed device removal." : "中继已确认移除设备。")}
              </p>}
              {state?.pairingError && <p role="alert" className="settings-help remote-feedback">
                {isEn ? "Pairing was not saved. Check credential storage and generate a new code." : "配对保存失败。请检查存储后重新生成二维码。"}
                {" "}{state.pairingError}
              </p>}
              {!pairingActive && notice("pairing")}
            </div>
            <button type="button" className="settings-button is-primary" disabled={disabled || !connected || !!showSetup} onClick={createPairing}>
              {registering ? (isEn ? "Preparing…" : "正在生成…") : pairingActive ? (isEn ? "Regenerate" : "重新生成") : (isEn ? "Generate QR code" : "生成配对二维码")}
            </button>
          </div>
          {pairing && pairingActive && (
            <div className="settings-row remote-pairing">
              <img alt={isEn ? "Pairing QR code" : "配对二维码"} width={220} height={220} draggable={false}
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.svg)}`} />
              <div>
                <div className="settings-label tabular-nums">
                  {isEn ? "Expires in " : "剩余有效期 "}{Math.floor(remainingSec / 60)}:{String(remainingSec % 60).padStart(2, "0")}
                </div>
                <p className="settings-help">
                  {isEn ? "A paired phone can access all MAIN projects and chats, change files and push code. Keep this code and link private." : "配对后可访问 MAIN 全部项目和聊天，修改文件并推送代码。请勿分享二维码或配对链接。"}
                </p>
                {!lan && <p className="settings-help">
                  {isEn ? "For lock-screen notifications on iOS 16.4+, use Share → Add to Home Screen in Safari and open MAIN from the Home Screen."
                    : "iOS 16.4 及以上版本如需锁屏通知，请在 Safari 中选择「分享 → 添加到主屏幕」，再从主屏幕打开 MAIN。"}
                </p>}
                <button type="button" className="settings-button is-icon" aria-label={isEn ? "Copy pairing link" : "复制配对链接"} title={isEn ? "Copy pairing link" : "复制配对链接"}
                  disabled={busy} onClick={() => void runAction("pairing",
                  () => navigator.clipboard.writeText(pairing.pairingUrl), isEn ? "Pairing link copied." : "已复制配对链接。")}>
                  <IconCopy className="size-3.5" aria-hidden="true" />
                </button>
                {notice("pairing")}
              </div>
            </div>
          )}
          {activePhones.map((phone) => {
            const online = onlinePhones.has(phone.phoneId);
            const missingKey = missingKeys.has(phone.phoneId);
            return (
              <div key={phone.phoneId} className="settings-row remote-wrap">
                <div>
                  <div className="settings-actions">
                    <span className="settings-label">{phone.name}</span>
                    <span className={`settings-status ${missingKey ? "is-warning" : online ? "is-success" : ""}`}>
                      {missingKey ? (isEn ? "Pair again" : "需重新配对")
                        : online ? (isEn ? "Online" : "在线") : (isEn ? "Offline" : "离线")}
                    </span>
                    <span className="settings-help">{phone.platform}</span>
                  </div>
                  <p className="settings-help">
                    {isEn ? "Paired " : "配对时间 "}{new Date(phone.pairedAt).toLocaleString(isEn ? "en-US" : "zh-CN")}
                    {" · ID "}<code>{phone.phoneId}</code>
                    {phone.relayUrl && <> · {phone.lanDirect ? (isEn ? "Direct LAN" : "局域网直连")
                      : (isEn ? "Cloud relay" : "云中继")} {phone.relayUrl}</>}
                  </p>
                </div>
                <button type="button" className="settings-button is-danger" disabled={disabled} onClick={() => revokePhone(phone.phoneId)}>
                  {isEn ? "Remove device" : "移除设备"}
                </button>
              </div>
            );
          })}
          {pending.map(phone => (
            <div key={phone.phoneId} className="settings-row remote-wrap">
              <div>
                <span className="settings-label">{phone.name}</span>
                <p className="settings-help" role="status">
                  {isEn ? "Blocked on this computer. Removal will retry when connected to the pairing relay."
                    : "本机已禁用，等待中继确认移除。连接到配对时的中继后会自动重试。"}
                  {" "}{phone.relayUrl}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>}

      {!firstPair && <>
      {connected && !lanMode && !showSetup && <section className="settings-group">
        <h4 className="settings-heading">{isEn ? "Relay and access" : "中继与访问"}</h4>
        <div className="settings-card">
          <div className="settings-block">
            <div className="settings-actions">
              <label className="settings-label" htmlFor="remote-invite">{isEn ? "Invite code" : "邀请码"}</label>
              {state?.hasInviteCode && configured}
            </div>
            <div className="settings-actions remote-fields">
              <input id="remote-invite" className="settings-field" type="password" autoComplete="off" disabled={disabled}
                value={inviteDraft} onChange={(e) => setInviteDraft(e.target.value)}
                placeholder={state?.hasInviteCode ? (isEn ? "Enter a replacement code" : "输入新邀请码以替换")
                  : (isEn ? "Only required for restricted relays" : "中继服务器要求验证时填写")} />
              <button type="button" className="settings-button" disabled={disabled || !inviteDraft.trim()}
                onClick={() => void updateConfig("invite", { inviteCode: inviteDraft.trim() }, isEn ? "Invite code saved." : "邀请码已保存。")}>
                {isEn ? "Update" : "更新"}
              </button>
              {state?.hasInviteCode && (
                <button type="button" className="settings-button is-danger" disabled={disabled}
                  onClick={() => void updateConfig("invite", { clearInviteCode: true }, isEn ? "Invite code cleared." : "邀请码已清除。")}>
                  {clear}
                </button>
              )}
            </div>
            {storage && <p className="settings-help flex items-center gap-1.5">
              <IconShield className="size-3.5" aria-hidden="true" />
              {isEn ? "Credential storage" : "凭证存储"} · {storage[language]}
            </p>}
            {notice("invite")}
          </div>
        </div>
      </section>}

      <section className="settings-group">
        <h4 className="settings-heading">{isEn ? "Push notifications" : "推送通知"}</h4>
        <div className="settings-card">
          {lanMode ? <div className="settings-block">
            <span className="settings-label">Web Push</span>
            <p className="settings-help">{isEn
              ? "Web Push is unavailable on LAN. Enabled Bark and ntfy channels still send notifications independently."
              : "局域网直连不支持 Web Push。已启用的 Bark 和 ntfy 仍会独立发送通知。"}</p>
          </div> : <div className="settings-row">
            <div>
              <span className="settings-label">Web Push</span>
              <p className="settings-help">{isEn ? "Receive lock-screen notifications from the web app." : "通过手机网页应用接收锁屏通知。"}</p>
              {notice("webPushEnabled")}
            </div>
            {pushSwitch("webPushEnabled", "Web Push")}
          </div>}
          <div className="settings-row">
            <div>
              <span className="settings-label">{toolLabel}</span>
              <p className="settings-help">{isEn ? "Notifications never include commands, code or message bodies." : "通知不包含命令、代码或消息正文。"}</p>
              {notice("includeToolName")}
            </div>
            {pushSwitch("includeToolName", toolLabel)}
          </div>
          <div className="settings-block">
            <div className="flex items-center justify-between gap-4">
              <div className="settings-actions">
                <span className="settings-label">Bark</span>
                {state?.hasBarkUrl && configured}
              </div>
              {pushSwitch("barkEnabled", "Bark")}
            </div>
            <div className="settings-actions remote-fields">
              <input className="settings-field" type="password" autoComplete="off" disabled={disabled} aria-label={isEn ? "Bark URL" : "Bark 地址"}
                placeholder="https://api.day.app/<device_key>" value={barkDraft} onChange={(e) => setBarkDraft(e.target.value)} />
              <button type="button" className="settings-button" disabled={disabled || !barkDraft.trim()}
                onClick={() => void updateConfig("bark", { barkUrl: barkDraft.trim() }, isEn ? "Bark URL saved." : "Bark 地址已保存。")}>
                {save}
              </button>
            </div>
            {notice("bark")}
            {notice("barkEnabled")}
          </div>
          <div className="settings-block">
            <div className="flex items-center justify-between gap-4">
              <div className="settings-actions">
                <span className="settings-label">ntfy</span>
                {state?.hasNtfyUrl && configured}
              </div>
              {pushSwitch("ntfyEnabled", "ntfy")}
            </div>
            <div className="settings-actions remote-fields">
              <input className="settings-field" type="password" autoComplete="off" disabled={disabled} aria-label={isEn ? "ntfy URL" : "ntfy 地址"}
                placeholder="https://ntfy.sh/<topic>" value={ntfyUrlDraft} onChange={(e) => setNtfyUrlDraft(e.target.value)} />
              <input className="settings-field remote-token" type="password" autoComplete="off" disabled={disabled}
                aria-label={isEn ? "ntfy token" : "ntfy 令牌"}
                placeholder={state?.hasNtfyToken ? (isEn ? "Replace token" : "替换已保存的令牌") : (isEn ? "Optional token" : "令牌（可选）")}
                value={ntfyTokenDraft} onChange={(e) => setNtfyTokenDraft(e.target.value)} />
              <button type="button" className="settings-button" disabled={disabled || (!ntfyUrlDraft.trim() && !ntfyTokenDraft.trim())}
                onClick={() => void updateConfig("ntfy", {
                  ...(ntfyUrlDraft.trim() && { ntfyUrl: ntfyUrlDraft.trim() }),
                  ...(ntfyTokenDraft.trim() && { ntfyToken: ntfyTokenDraft.trim() }),
                }, isEn ? "ntfy settings saved." : "ntfy 配置已保存。")}>
                {save}
              </button>
            </div>
            {notice("ntfy")}
            {notice("ntfyEnabled")}
          </div>
          <div className="settings-row remote-wrap">
            <p className="settings-help">{isEn ? "Test all enabled channels." : "通过已启用的通道测试推送。"}</p>
            <button type="button" className="settings-button" disabled={disabled || !state?.enabled || pushBusy ||
              (lanMode && !state?.push.barkEnabled && !state?.push.ntfyEnabled)}
              onClick={() => void testPush()}>
              {pushBusy ? (isEn ? "Waiting for receipts…" : "等待回执…") : (isEn ? "Send test notification" : "发送测试推送")}
            </button>
          </div>
          {pushResults && <div className="settings-block" aria-live="polite">
            {!pushResults.length && <p className="settings-help remote-feedback" role="alert">
              {isEn ? "No push channels enabled." : "未启用任何推送通道。"}
            </p>}
            {pushResults.map(result => <p key={result.channel} className="settings-help remote-feedback"
              role={result.status === "accepted" ? "status" : "alert"}>{describePush(result, isEn)}</p>)}
          </div>}
          {feedback?.area === "push" && <div className="settings-block">{notice("push")}</div>}
        </div>
      </section>

      <section className="settings-group">
        <h4 className="settings-heading">{isEn ? "While remote control is on" : "远程控制开启时"}</h4>
        <div className="settings-card">
          <div className="settings-row">
            <span className="settings-label">{trayLabel}</span>
            <ToggleSwitch aria-label={trayLabel} checked={!!state?.minimizeToTray} disabled={disabled}
              onCheckedChange={(minimizeToTray) => void updateConfig("background", { minimizeToTray })} />
          </div>
          <div className="settings-row">
            <span className="settings-label">{wakeLabel}</span>
            <ToggleSwitch aria-label={wakeLabel} checked={!!state?.keepAwake} disabled={disabled}
              onCheckedChange={(keepAwake) => void updateConfig("background", { keepAwake })} />
          </div>
          {feedback?.area === "background" && <div className="settings-block">{notice("background")}</div>}
        </div>
      </section>

      <section className="settings-group">
        <h4 className="settings-heading">{isEn ? "Local audit log" : "本地审计日志"}</h4>
        <div className="settings-card">
          <div className="settings-row remote-wrap">
            <span className="settings-help">{isEn ? "Up to 50 recent entries with sensitive details redacted." : "显示最近 50 条记录，敏感信息已脱敏。"}</span>
            <div className="settings-actions">
              <button type="button" className="settings-button" disabled={busy}
                onClick={() => void runAction("audit", loadAudit)}>
                <IconRefresh className="size-3.5" aria-hidden="true" />
                {isEn ? "Refresh" : "刷新"}
              </button>
              <button type="button" className="settings-button is-danger" disabled={busy || !audit.length}
                onClick={() => void runAction("audit", async () => {
                  await invoke("remote_control_clear_audit_log");
                  setAudit([]);
                  setAuditError("");
                })}>
                {isEn ? "Clear" : "清空"}
              </button>
            </div>
          </div>
          <div className="settings-block">
            {notice("audit")}
            {auditError && <p className="settings-help remote-feedback" role="alert">{auditError}</p>}
            {audit.length === 0
              ? !auditError && <p className="settings-help">{isEn ? "No entries yet." : "暂无审计记录。"}</p>
              : <ul className="remote-audit">
                {audit.map((entry, idx) => (
                  <li key={`${entry.ts}-${idx}`}>
                    <time className="tabular-nums">{new Date(entry.ts).toLocaleString(isEn ? "en-US" : "zh-CN")}</time>
                    <span className={`settings-status ${entry.ok ? "is-success" : "is-error"}`}>{entry.event}</span>
                    {entry.action && <code>{entry.action}</code>}
                    {entry.phoneName && <span>{entry.phoneName}</span>}
                    {entry.reason && <span>{entry.reason}</span>}
                  </li>
                ))}
              </ul>}
          </div>
        </div>
      </section>
      </>}
    </div>
  );
}

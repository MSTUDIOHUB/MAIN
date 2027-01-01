import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { IconFolderOpen, IconRefresh } from "./Icons";
import { localOmlxPort, type LocalImageModel } from "../lib/localImageModels";

interface Props {
  language: "zh" | "en";
  value: string;
  endpoint: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

export function LocalImageModelSelect({ language, value, endpoint, disabled, onChange }: Props) {
  const zh = language === "zh";
  const title = zh ? "图片模型" : "Image model";
  const browse = zh ? "选择图片模型目录" : "Choose image model folder";
  const scan = zh ? "重新扫描图片模型" : "Rescan image models";
  const incomplete = zh ? "文件未齐" : "Incomplete";
  const [models, setModels] = useState<LocalImageModel[]>([]);
  const [scanning, setScanning] = useState(true);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const current = models.find(m => m.path === value);
  const available = localOmlxPort(endpoint) !== undefined;

  useEffect(() => {
    let active = true;
    setError(false);
    setScanning(true);
    void invoke<LocalImageModel[]>("list_local_image_models", { selected: value || null })
      .then(results => { if (active) setModels(Array.isArray(results) ? results : []); })
      .catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setScanning(false); });
    return () => { active = false; };
  }, [value, revision]);

  const choose = async () => {
    try {
      const path = await open({ directory: true, multiple: false, title: browse });
      if (typeof path === "string") onChange(path);
    } catch {
      setError(true);
    }
  };

  const feedback = !available
    ? (zh ? "交替加载需要本机 oMLX 地址。" : "Model swapping requires a loopback oMLX endpoint.")
    : error ? (zh ? "无法读取图片模型目录，请重新扫描。" : "Could not read image folders. Rescan to retry.")
    : scanning ? ""
    : value && !current ? (zh ? "未找到 MFLUX 权重索引，请检查目录。" : "No MFLUX weight index found. Check the folder.")
    : current && !current.complete ? (zh ? "文件未齐，已保留选择。下载完成后可重新扫描。" : "Selection saved. Rescan once the download finishes.")
    : !models.length ? (zh ? "未发现图片模型，可手动选择目录。" : "No image models found. Choose a folder to add one.")
    : "";

  return (
    <div className="settings-pref is-wide">
      <div className="settings-pref__info">
        <label htmlFor="local-image-model-select" className="settings-pref__title">{title}</label>
        <p className="settings-pref__desc">{zh
          ? "MAIN 对话和 Canvas 共用此图片模型。出图在本机独立运行，保留当前执行模型，无需安装绘图技能。"
          : "MAIN chat and Canvas share this image model. Local rendering runs in a separate process and keeps the active model loaded. No drawing skill is required."}</p>
        {feedback && <p role="status" className={`settings-pref__feedback${error || !available || (value && !current) ? " is-error" : ""}`}>{feedback}</p>}
      </div>
      <div className="settings-pref__control">
        <select id="local-image-model-select" data-testid="local-image-model-select" className="settings-field"
          title={value || title} disabled={disabled || scanning} value={value} onChange={e => onChange(e.target.value)}>
          <option value="">{zh ? "未启用" : "Off"}</option>
          {value && !current && <option value={value}>{value.split(/[\\/]/).pop() || value}</option>}
          {models.map(model => (
            <option key={model.path} value={model.path} title={model.path}>
              {model.name}{model.complete ? "" : ` · ${incomplete}`}
            </option>
          ))}
        </select>
        <button type="button" className="settings-button" aria-label={browse} title={browse}
          disabled={disabled || scanning} onClick={choose}>
          <IconFolderOpen className="h-4 w-4" aria-hidden="true" />
        </button>
        <button type="button" className="settings-button" aria-label={scan} title={scan}
          disabled={disabled || scanning} onClick={() => setRevision(v => v + 1)}>
          <IconRefresh className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

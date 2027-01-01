import { useEffect, useState } from "react";
import type { ArtInput } from "../../../lib/canvasArtwork";
import { IconImageIcon, IconPlus, IconSearch, IconFolderOpen } from "../../Icons";
import { readPicture } from "./artData";

function Thumbnail({ node, workspace }: { node: ArtInput; workspace: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let active = true;
    void readPicture(node, workspace).then(url => { if (active) setSrc(url); }).catch(() => { if (active) setSrc(""); });
    return () => { active = false; };
  }, [node, workspace]);
  return src ? <img alt="" loading="lazy" src={src} /> : <IconImageIcon className="canvas-glyph" />;
}

export function ArtLibrary({ assets, current, zh, onOpen, onNew, onImport, workspace }: {
  assets: ArtInput[]; current?: string; zh: boolean; workspace: string;
  onOpen: (asset: ArtInput) => void; onNew: () => void; onImport: () => void;
}) {
  const [search, setSearch] = useState("");
  const matches = assets.filter(a => a.title.toLocaleLowerCase().includes(search.toLocaleLowerCase().trim())).reverse();
  return <section className="art-library" aria-label={zh ? "画布图片" : "Canvas images"}>
    <header><strong>{zh ? "图片库" : "Images"}</strong><span>{assets.length}</span>
      <button type="button" title={zh ? "新建空白图" : "New blank"} aria-label={zh ? "新建空白图" : "New blank"}
        onClick={onNew}><IconPlus className="canvas-glyph" /></button></header>
    <label className="art-find"><IconSearch className="canvas-glyph" />
      <input type="search" placeholder={zh ? "查找图片" : "Find images"} value={search} onChange={e => setSearch(e.target.value)}/>
    </label>
    <div className="art-thumb-list">
      {matches.map(asset => {
        const art = asset.kind === "asset" && asset.artwork;
        return <button type="button" key={asset.id} onClick={() => onOpen(asset)}
          aria-pressed={asset.id === current} title={asset.title}>
          <span className="art-thumb"><Thumbnail workspace={workspace} node={asset} /></span>
          <span><b>{asset.title}</b><small>{art
            ? (art.options.pixel ? zh ? "像素" : "Pixel" : zh ? "原画" : "Art") + " · " + art.width + " × " + art.height
            : asset.kind === "file" ? zh ? "项目文件" : "Project file" : zh ? "已导入" : "Imported"}</small></span>
        </button>;
      })}
      {!matches.length && <p>{search ? zh ? "未找到图片" : "No matches" : zh ? "此画布还没有图片" : "No images on this board"}</p>}
    </div>
    <button type="button" className="art-import" onClick={onImport}><IconFolderOpen className="canvas-glyph" />{zh ? "导入图片" : "Import image"}</button>
  </section>;
}
